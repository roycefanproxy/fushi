// T16 Q6/Q7: sessions start from the owner's login-shell environment, filtered of secrets by name and by
// value; include/exclude and process.path apply live; a change of the shell's files captures again; a
// failed capture keeps the last good set and tells the owner once; reports carry names, never values.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { larkModule } from "../src/adapters/lark/index.ts";
import { envReportLines } from "../src/core/process/envreport.ts";
import { neverPassedFor } from "../src/core/process/envshape.ts";
import {
  captureArgv,
  filterEnv,
  globMatch,
  looksRandom,
  type ProcessConfig,
  parseCapture,
  ShellEnv,
  secretValueReason,
  watchedFiles,
} from "../src/core/process/shellenv.ts";
import type { SpawnOptions, SpawnResult } from "../src/core/process/spawn.ts";
import { sessionEnv } from "../src/runtimes/claude/env.ts";
import { fakeAdapterModule } from "./support/fake-modules.ts";

/** The built-in map's never-passed names and a second chat platform's bot names (`CHAT_APP_*`). */
const NEVER: readonly RegExp[] = neverPassedFor([
  larkModule,
  fakeAdapterModule("chat", { secretEnvPatterns: [/^CHAT_APP_/i] }),
]);

/** A session that hasn't read outside content (its profile's clean definition). */
const CLEAN = { outside: false };
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXZhbHVlLWhlcmU";
const RANDOM = "Zq8v3XkP1mN7rT2wY5bC9dF4gH6jL0sA";
const SHELL_VARS: Record<string, string> = {
  PATH: "/Users/o/go/bin:/opt/homebrew/bin:/usr/bin:/bin",
  HOME: "/Users/o",
  USER: "o",
  LANG: "en_US.UTF-8",
  SHELL: "/bin/zsh",
  GOPATH: "/Users/o/go",
  GOPROXY: "https://goproxy.example,direct",
  HTTPS_PROXY: "http://proxy.example:8080",
  no_proxy: "localhost,.example",
  EDITOR: "vim",
  PNPM_HOME: "/Users/o/Library/pnpm",
  GITHUB_TOKEN: "ghp_notreallyatoken",
  CHAT_APP_SECRET: "bot-secret-value",
  CHAT_APP_ID: "cli_123",
  MY_PASSWORD: "hunter2",
  AWS_REGION: "us-east-1",
  SIGNING_KEY: "abc",
  OPAQUE: JWT,
  AUTH_HEADER: "Bearer abc.def",
  CERT: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----",
  DB_URL: "postgres://app:s3cret@db.example:5432/app",
  BLOB: RANDOM,
  GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  HAS_FUSHI: "prefix-very-secret-value",
  SHLVL: "2",
  PWD: "/Users/o",
  _: "/usr/bin/env",
};
const SECRETS = new Map([["LARK_APP_SECRET", "very-secret-value"]]);

function capture(vars: Record<string, string>, noise = "Welcome!\n"): string {
  return `${noise}__FUSHI_ENV_START__\n${Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join("\0")}\0\n__FUSHI_ENV_END__\n`;
}

function result(stdout: string, extra: Partial<SpawnResult> = {}): SpawnResult {
  const stream = (text: string) => ({
    text,
    truncated: false,
    lines: 0,
    totalLines: 0,
    totalBytes: text.length,
  });
  return {
    stdout: stream(stdout),
    stderr: stream(""),
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 1,
    ...extra,
  };
}

describe("filtering", () => {
  it("drops secret-like names and values, shell internals and FUSHI's secrets; keeps the rest", () => {
    const { passed, dropped } = filterEnv({
      raw: SHELL_VARS,
      secrets: SECRETS,
      never: NEVER,
      rules: { include: [], exclude: [] },
    });
    const why = Object.fromEntries(dropped.map((d) => [d.name, d.reason]));
    assert.deepEqual(why, {
      // `AUTH` as a word of the name (src/core/process/envshape.ts), before its value is read.
      AUTH_HEADER: "secret-like name",
      AWS_REGION: "secret-like name",
      BLOB: "value looks like a random token",
      CERT: "value holds a PEM block",
      DB_URL: "value has credentials in a URL",
      CHAT_APP_ID: "bot or FUSHI credentials",
      CHAT_APP_SECRET: "bot or FUSHI credentials",
      GITHUB_TOKEN: "secret-like name",
      HAS_FUSHI: "holds a FUSHI secret",
      MY_PASSWORD: "secret-like name",
      OPAQUE: "value looks like a JWT",
      PWD: "shell internal",
      SHLVL: "shell internal",
      SIGNING_KEY: "secret-like name",
      _: "shell internal",
    });
    assert.deepEqual(Object.keys(passed).sort(), [
      "EDITOR",
      "GIT_SHA",
      "GOPATH",
      "GOPROXY",
      "HOME",
      "HTTPS_PROXY",
      "LANG",
      "PATH",
      "PNPM_HOME",
      "SHELL",
      "USER",
      "no_proxy",
    ]);
  });

  it("only sessions.env.pass keeps a credential-shaped name (include doesn't); exclude always drops; neither passes bot or FUSHI secrets", () => {
    const { passed, dropped } = filterEnv({
      raw: SHELL_VARS,
      secrets: SECRETS,
      never: NEVER,
      rules: { include: ["GITHUB_TOKEN", "CHAT_*", "HAS_FUSHI"], exclude: ["EDITOR", "GO*"] },
    });
    assert.equal(passed.GITHUB_TOKEN, undefined, "include doesn't override the shape");
    const passing = filterEnv({
      raw: SHELL_VARS,
      secrets: SECRETS,
      never: NEVER,
      rules: { include: [], exclude: [], pass: ["GITHUB_TOKEN", "CHAT_APP_SECRET"] },
    });
    assert.equal(passing.passed.GITHUB_TOKEN, "ghp_notreallyatoken");
    assert.equal(
      passing.dropped.find((d) => d.name === "CHAT_APP_SECRET")?.reason,
      "bot or FUSHI credentials",
      "pass never lets the bot's credentials through",
    );
    for (const n of ["CHAT_APP_SECRET", "CHAT_APP_ID", "HAS_FUSHI", "EDITOR", "GOPATH", "GOPROXY"])
      assert.equal(passed[n], undefined, n);
    assert.equal(dropped.find((d) => d.name === "EDITOR")?.reason, "excluded by process.env.exclude");
  });

  it("value patterns: paths and hashes are not random tokens", () => {
    assert.equal(looksRandom("/Users/owner/go_repos/src/code.example.org/team/monorepo"), false);
    assert.equal(looksRandom("0123456789abcdef0123456789abcdef01234567"), false);
    assert.equal(looksRandom(RANDOM), true);
    assert.equal(secretValueReason("PATH=/a:/b"), undefined);
    assert.equal(globMatch("*_PROXY", "HTTPS_PROXY"), true);
    assert.equal(globMatch("GO*", "GOPATH"), true);
    assert.equal(globMatch("GO*", "XGO"), false);
  });

  it("parses the output between the markers, whatever the rc files print around it", () => {
    assert.deepEqual(parseCapture(capture({ A: "1", B: "two\nlines" }, "motd\n")), {
      A: "1",
      B: "two\nlines",
    });
    assert.equal(parseCapture("no markers here"), undefined);
    assert.deepEqual(captureArgv("/bin/zsh").slice(0, 4), ["/bin/zsh", "-l", "-i", "-c"]);
    assert.deepEqual(captureArgv("/opt/homebrew/bin/fish").slice(0, 3), [
      "/opt/homebrew/bin/fish",
      "-l",
      "-c",
    ]);
  });
});

function fixture(o: { config?: Partial<ProcessConfig> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "fenv-"));
  const config: ProcessConfig = { env: { include: [], exclude: [] }, ...o.config };
  const runs: Array<{ argv: readonly string[]; options: SpawnOptions }> = [];
  const notes: string[] = [];
  let next: () => SpawnResult = () => result(capture(SHELL_VARS));
  const env = new ShellEnv({
    neverPassed: NEVER,
    config: () => config,
    secrets: () => SECRETS,
    baseEnv: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      SHELL: "/bin/zsh",
      LANG: "C",
      XPC_SERVICE_NAME: "fushi.fushid.fushi",
    },
    home,
    notify: (t) => notes.push(t),
    run: async (argv, options) => {
      runs.push({ argv, options });
      return next();
    },
    now: () => new Date("2026-11-15T10:00:00Z"),
  });
  return { home, config, runs, notes, env, set: (f: () => SpawnResult) => (next = f) };
}

describe("ShellEnv", () => {
  it("captures once through the spawn helper, then gives each profile its share", async () => {
    const f = fixture();
    await f.env.start();
    f.env.stop();
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0]?.argv[0], "/bin/zsh");
    assert.equal(f.runs[0]?.options.timeoutMs, 15_000);
    const owner = f.env.forSession("owner", CLEAN)?.env ?? {};
    assert.equal(owner.EDITOR, "vim");
    assert.equal(owner.CHAT_APP_SECRET, undefined);
    assert.equal(owner.GITHUB_TOKEN, undefined);
    const coding = f.env.forSession("coding", CLEAN);
    assert.deepEqual(coding?.names?.sort(), [
      "GOPATH",
      "GOPROXY",
      "HOME",
      "HTTPS_PROXY",
      "LANG",
      "PATH",
      "PNPM_HOME",
      "SHELL",
      "USER",
      "no_proxy",
    ]);
    // A group session: nothing from the shell (fushid's own basics, as before).
    assert.equal(f.env.forSession("group", CLEAN), undefined);
    // The session's environment as the Claude Code process gets it.
    const built = sessionEnv({
      never: NEVER,
      profile: "coding",
      outside: false,
      secrets: SECRETS,
      claudeConfigDir: "/c",
      baseEnv: coding?.env ?? {},
      extra: coding?.names ?? [],
    });
    assert.equal(built.GOPROXY, "https://goproxy.example,direct");
    assert.equal(built.EDITOR, undefined);
  });

  it("process.path and include/exclude are read live; process.shell captures again", async () => {
    const f = fixture();
    await f.env.refresh(true);
    f.config.path = ["~/bin", "/usr/bin"];
    f.config.env = { include: ["GITHUB_TOKEN"], exclude: ["EDITOR"] };
    const owner = f.env.forSession("owner", CLEAN)?.env ?? {};
    assert.equal(owner.PATH, `${f.home}/bin:/usr/bin`);
    // Safeguards §3 (owner decision 2026-11-20): `include` doesn't pass a credential-shaped name, to the owner
    // or to coding; only `sessions.env.pass` does.
    assert.equal(owner.GITHUB_TOKEN, undefined);
    assert.equal(owner.EDITOR, undefined);
    assert.ok(!f.env.forSession("coding", CLEAN)?.names?.includes("GITHUB_TOKEN"));
    // `fushi env` lists what a session's process gets, through the same policy.
    const report = f.env.report();
    assert.ok(!report.profiles.owner.includes("GITHUB_TOKEN"));
    assert.ok(!report.profiles.coding.includes("GITHUB_TOKEN"));
    assert.ok(report.profiles.owner.includes("PATH"));
    assert.equal(f.env.forSession("group", CLEAN)?.env.PATH, `${f.home}/bin:/usr/bin`);
    assert.equal(f.runs.length, 1);
    await f.env.refresh();
    assert.equal(f.runs.length, 1, "nothing changed: no new capture");
    f.config.shell = "/opt/homebrew/bin/fish";
    await f.env.refresh();
    assert.equal(f.runs.length, 2);
    assert.equal(f.runs[1]?.argv[0], "/opt/homebrew/bin/fish");
  });

  it("an edit of ~/.zshrc or a file under ~/.config/fish captures again", async () => {
    const f = fixture();
    await f.env.refresh(true);
    writeFileSync(join(f.home, ".zshrc"), "export EDITOR=nvim\n");
    f.set(() => result(capture({ ...SHELL_VARS, EDITOR: "nvim" })));
    await f.env.refresh();
    assert.equal(f.runs.length, 2);
    assert.equal(f.env.forSession("owner", CLEAN)?.env.EDITOR, "nvim");
    mkdirSync(join(f.home, ".config", "fish", "conf.d"), { recursive: true });
    writeFileSync(join(f.home, ".config", "fish", "conf.d", "go.fish"), "set -x GOPATH ~/go\n");
    assert.ok(watchedFiles(f.home).some((p) => p.endsWith("conf.d/go.fish")));
    await f.env.refresh();
    assert.equal(f.runs.length, 3);
    utimesSync(join(f.home, ".zshrc"), new Date(), new Date(Date.now() + 5000));
    await f.env.refresh();
    assert.equal(f.runs.length, 4);
  });

  it("a failed capture keeps the last good set and tells the owner once, until one works", async () => {
    const f = fixture();
    await f.env.refresh(true);
    f.set(() => result("", { timedOut: true, exitCode: null }));
    await f.env.refresh(true);
    await f.env.refresh(true);
    assert.equal(f.notes.length, 1);
    assert.match(
      f.notes[0] ?? "",
      /couldn't read your shell's environment: \/bin\/zsh took longer than 15 s/,
    );
    assert.equal(f.env.forSession("owner", CLEAN)?.env.EDITOR, "vim", "the last good set stays");
    assert.match(f.env.report().error ?? "", /took longer/);
    f.set(() => result(capture(SHELL_VARS)));
    await f.env.refresh(true);
    assert.equal(f.env.report().error, undefined);
    f.set(() => result("garbage"));
    await f.env.refresh(true);
    assert.equal(f.notes.length, 2);
  });

  it("before any good capture, owner sessions keep fushid's own environment", async () => {
    const f = fixture();
    f.set(() => result("", { error: "spawn /bin/zsh ENOENT", exitCode: null }));
    await f.env.refresh(true);
    assert.equal(f.env.forSession("owner", CLEAN), undefined);
    assert.match(f.notes[0] ?? "", /could not start/);
  });

  it("reports names only: `fushi env` and `/fushi env` never show a value", async () => {
    const f = fixture();
    await f.env.refresh(true);
    const r = f.env.report();
    assert.equal(r.shell, "/bin/zsh");
    assert.equal(r.capturedAt, "2026-11-15T10:00:00.000Z");
    const text = [JSON.stringify(r), ...envReportLines(r, new Date("2026-11-15T10:01:00Z"))].join("\n");
    // The shell itself is named (it is the capture's source, not a passed value).
    for (const [k, v] of Object.entries(SHELL_VARS))
      if (k !== "SHELL" && v.length > 3) assert.ok(!text.includes(v), `value leaked: ${v}`);
    assert.ok(!text.includes("very-secret-value"));
    assert.match(text, /GITHUB_TOKEN: secret-like name/);
    assert.match(text, /Shell: \/bin\/zsh \(captured 1 min ago\)/);
  });

  it("captures from a real login shell (sh) between the markers", async () => {
    const home = mkdtempSync(join(tmpdir(), "fenv-"));
    writeFileSync(join(home, ".profile"), 'echo "hello from .profile"\nexport FUSHI_TEST_VAR=from-profile\n');
    const env = new ShellEnv({
      neverPassed: NEVER,
      config: () => ({ shell: "/bin/sh", env: { include: [], exclude: [] } }),
      secrets: () => new Map(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: home, SHELL: "/bin/sh" },
      home,
    });
    await env.refresh(true);
    assert.equal(env.report().error, undefined);
    assert.equal(env.forSession("owner", CLEAN)?.env.FUSHI_TEST_VAR, "from-profile");
  });
});
