// The world of tools/deploy-live.sh's tests, test/deploy*.test.ts (upgrade walkthrough §2.7, §2.10; journeys
// e, h, j, l), split over files so they run in parallel. Against a temp FUSHI_HOME: a temp origin repo
// holding a tiny fake project with annotated release tags, served by a fake GitHub on node:http
// (test/support/fake-github.ts: the REST API and codeload's tarballs, made by `git archive`), a fake `pnpm`
// and `launchctl`, and the real git, node, tar and sqlite3. The fake project's `src/cli/main.ts` answers
// `status --json` and `shutdown [--restart]` from a state folder; a restart, and `launchctl kickstart`, run
// a fake launcher that consumes `next`. Whether that start is a trial is the real trial's own test
// (`trialOf`, src/core/upgrade/trial.ts, on the state.json the switch wrote), and a trial's promotion and
// giving up write state.json and `current` through the real helpers.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { spawnProcess } from "../../src/core/process/spawn.ts";
import { FakeGitHub } from "./fake-github.ts";
import { git, type RepoFile, TempRepo } from "./gitrepo.ts";

export const ROOT = resolve(import.meta.dirname, "..", "..");
export const SCRIPT = join(ROOT, "tools", "deploy-live.sh");
export const SQLITE = "/usr/bin/sqlite3";

// --- the fake project, committed to the origin ---------------------------------------------------------

const PACKAGE = (engines: string) =>
  `${JSON.stringify({ name: "fake", private: true, type: "module", engines: { node: engines } }, null, 2)}\n`;

// `--check --json`: refused with the text of $FUSHI_HOME/CHECK_FAIL; `canRun: false` with CANNOT_RUN.
const FAKE_DAEMON = `import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (!args.includes("--check") || !args.includes("--json")) process.exit(9);
const home = process.env.FUSHI_HOME || "";
const schema = { registry: 19, code: 19, floor: 18, new: [], canRun: true };
if (existsSync(join(home, "CHECK_FAIL"))) {
  const error = readFileSync(join(home, "CHECK_FAIL"), "utf8").trim();
  console.error("config refused");
  console.log(JSON.stringify({ ok: false, config: { ok: false, error }, schema }));
  process.exit(1);
}
const reg = join(home, "registry", "fushi.sqlite");
if (existsSync(join(home, "CANNOT_RUN")) || (existsSync(reg) && readFileSync(reg).includes("TOO_NEW"))) {
  const s = { ...schema, registry: 23, canRun: false, reason: "registry floor 22 is above this release's 19" };
  console.log(JSON.stringify({ ok: false, config: { ok: true }, schema: s }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, config: { ok: true }, schema }));
`;

// The CLI: state in $FAKE_STATE (running = the answering fushid; upgrade = an open upgrade; fetch_fail;
// trial_fails = the trial gives up and the old commit runs again). A trial promotes on its second status.
export const FAKE_CLI = `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { listStates, setLink, writeState } = await import(process.env.FAKE_FILES);
const state = process.env.FAKE_STATE;
const app = join(process.env.FUSHI_HOME, "app");
const args = process.argv.slice(2);
appendFileSync(join(state, "cli.log"), args.join(" ") + "\\n");
const runningFile = join(state, "running");
if (args[0] === "status") {
  if (!existsSync(runningFile)) { console.error("fushid isn't running"); process.exit(1); }
  const r = JSON.parse(readFileSync(runningFile, "utf8"));
  if (r.trial) {
    r.polls += 1;
    if (r.polls >= 2) {
      const s = listStates(process.env.FUSHI_HOME)[0];
      if (existsSync(join(state, "trial_fails"))) {
        writeState(process.env.FUSHI_HOME, { ...s, state: "not_confirmed", reason: "the chat didn't connect" });
        r.commit = r.old;
      } else {
        setLink(app, "current", r.slot);
        writeState(process.env.FUSHI_HOME, { ...s, state: "promoted", promotedAt: new Date().toISOString() });
      }
      r.trial = false;
    }
    writeFileSync(runningFile, JSON.stringify(r));
  }
  const out = { serverVersion: "0.0.0", commit: r.commit, trial: r.trial, pid: 4242, state: "running" };
  if (existsSync(join(state, "upgrade"))) out.upgrade = { id: "u7", state: "draining", to: "v9.9.9" };
  console.log(JSON.stringify(out));
} else if (args[0] === "shutdown") {
  if (!existsSync(runningFile)) process.exit(1);
  rmSync(runningFile);
  if (args.includes("--restart")) (await import(process.env.FAKE_LAUNCHER)).start();
  console.log("Shut down.");
} else if (args[0] === "releases" && args[1] === "fetch" && !existsSync(join(state, "old_cli"))) {
  const fail = join(state, "fetch_fail");
  console.log(JSON.stringify(existsSync(fail) ? { ok: false, reason: readFileSync(fail, "utf8").trim() } : { ok: true }));
} else {
  process.exit(2);
}
`;

export const BASE = {
  "package.json": PACKAGE(">=20"),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "tools/schema.ts": "console.log(JSON.stringify({ schema: 19, floor: 18 }));\n",
  "src/daemon/main.ts": FAKE_DAEMON,
  "src/cli/main.ts": FAKE_CLI,
  "README.md": "fake\n",
};

// --- the fakes outside the project ---------------------------------------------------------------------

// The launcher (§2.7): `next` renamed away and started on trial, else `current`.
const FAKE_LAUNCHER = `import { appendFileSync, lstatSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const { trialOf } = await import(process.env.FAKE_TRIAL);
export function start() {
  const state = process.env.FAKE_STATE;
  const app = join(process.env.FUSHI_HOME, "app");
  const current = readlinkSync(join(app, "current"));
  let slot = current;
  let trial = false;
  try {
    lstatSync(join(app, "next"));
    slot = readlinkSync(join(app, "next"));
    renameSync(join(app, "next"), join(app, "next.used"));
    // fushid's own test: its slot isn't current, and the newest unreported state.json names its commit.
    trial = trialOf({ home: process.env.FUSHI_HOME, appDir: app, root: slot, commit: basename(slot) }) !== undefined;
  } catch {}
  const r = { commit: basename(slot).slice(0, 12), trial, slot, old: basename(current), polls: 0 };
  writeFileSync(join(state, "running"), JSON.stringify(r));
  appendFileSync(join(state, "launcher.log"), "start " + r.commit + (trial ? " trial" : "") + "\\n");
}
if (import.meta.main) start();
`;

const FAKE_LAUNCHCTL = `#!/bin/bash
echo "$*" >> "$FAKE_STATE/launchctl.log"
case "$1" in
  print)
    [ -f "$FAKE_STATE/installed" ] || exit 113
    echo "state = waiting"
    [ -f "$FAKE_STATE/running" ] && printf '\\tpid = 4242\\n'
    exit 0 ;;
  kickstart) exec "$FAKE_NODE_BIN" "$FAKE_LAUNCHER" ;;
  kill) rm -f "$FAKE_STATE/running" ;;
  bootout) rm -f "$FAKE_STATE/running" "$FAKE_STATE/installed" ;;
  bootstrap) touch "$FAKE_STATE/installed"; exec "$FAKE_NODE_BIN" "$FAKE_LAUNCHER" ;;
esac
exit 0
`;

const FAKE_PNPM = `#!/bin/bash
echo "$*" >> "$FAKE_STATE/pnpm.log"
case " $* " in
  *" --offline "*) if [ -n "\${FAKE_PNPM_OFFLINE_FAIL:-}" ]; then echo "ERR_PNPM_NO_OFFLINE_TARBALL" >&2; exit 1; fi ;;
  *" --prefer-offline "*) if [ -n "\${FAKE_PNPM_ONLINE_FAIL:-}" ]; then echo "ERR_PNPM_META_FETCH_FAIL" >&2; exit 1; fi ;;
esac
mkdir -p node_modules
exit 0
`;

/**
 * The time a deploy test, and one run of the script in it, may take. A run starts dozens of processes (git,
 * node, tar, sqlite3, the fakes); on a Mac whose endpoint scanner checks each new one, with the whole suite
 * running beside it, a run took 20 to 40 s and a test of six runs past 120 s. These only stop a hung run:
 * a test that waits on the script ends with it, and no wait of the script's own is counted in time (its
 * waits for fushid are counted in looks, `FUSHI_WAIT_SECONDS` / `FUSHI_POLL_SECONDS`).
 */
export const RUN_MS = 5 * 60_000;
export const DEPLOY_TEST_MS = 10 * 60_000;

export async function sh(cwd: string, argv: string[], env: Record<string, string> = {}) {
  const r = await spawnProcess(argv, {
    env: { kind: "allowlist" },
    secrets: new Map(),
    set: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...env },
    cwd,
    timeoutMs: RUN_MS,
  });
  return { code: r.exitCode, out: r.stdout.text, err: r.stderr.text };
}

export const sha12 = (sha: string) => sha.slice(0, 12);
export const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

export interface OriginRepo {
  readonly dir: string;
  commit(files: Record<string, RepoFile>, message?: string): Promise<string>;
}

export interface Origin {
  repo: OriginRepo;
  gh: FakeGitHub;
  /** By release: v900, v901 (also the lightweight v9.0.3, v2-test and v9.0.4), v902 (no tools/schema.ts),
   * v910 (engines >=99), head (main's tip), side (v9.2.0, off main). */
  c: Record<string, string>;
}

/** A fresh origin and its fake GitHub, closed after the test `t` (or in `after(() => origin.gh.close())`). */
export async function makeOrigin(t?: Pick<TestContext, "after" | "signal">): Promise<Origin> {
  const repo = await TempRepo.create("fdep-origin-");
  const d = repo.dir;
  const tag = (name: string, ...msg: string[]) =>
    git(["tag", "-a", name, ...msg.flatMap((m) => ["-m", m])], d);
  const c: Record<string, string> = {};
  c.v900 = await repo.commit(BASE, "base");
  await tag("v9.0.0", "v9.0.0", "tests: 3 (run twice) · node 26.11.0 · schema 19 · floor 18");
  c.v901 = await repo.commit({ "README.md": "two\n" }, "two");
  await tag("v9.0.1", "v9.0.1");
  await git(["tag", "v9.0.3"], d);
  await tag("v2-test", "not a release");
  await tag("v9.0.4", "v9.0.4");
  c.v902 = await repo.commit({ "tools/schema.ts": null, "README.md": "old\n" }, "old release");
  await tag("v9.0.2", "v9.0.2", "tests: 3 (run twice) · node 26.11.0 · schema 18 · floor 17");
  c.v910 = await repo.commit({ "package.json": PACKAGE(">=99") }, "node 99");
  await tag("v9.1.0", "v9.1.0");
  c.v930 = await repo.commit(
    { ...BASE, "tools/schema.ts": "console.log(JSON.stringify({ schema: 30, floor: 25 }));\n" },
    "contract",
  );
  await tag("v9.3.0", "v9.3.0", "tests: 3 (run twice) · node 26.11.0 · schema 30 · floor 25");
  c.head = await repo.commit({ ...BASE, "README.md": "head\n" }, "head");
  await git(["checkout", "--quiet", "-b", "side"], d);
  c.side = await repo.commit({ "README.md": "side\n" }, "side");
  await tag("v9.2.0", "v9.2.0");
  await git(["checkout", "--quiet", "main"], d);
  const gh = await FakeGitHub.start(d, "owner/fushi", t);
  return { repo, c, gh };
}

/** A dedicated FakeGitHub over a shared read-only origin repo (0 git spawns): for tests that mutate `gh` or count `gh.requests`. */
export async function originView(base: Origin, t?: Pick<TestContext, "after" | "signal">): Promise<Origin> {
  const gh = await FakeGitHub.start(base.repo.dir, "owner/fushi", t);
  return { repo: base.repo, c: base.c, gh };
}

/** A copied origin repo and dedicated FakeGitHub (0 git spawns to build): for tests that add or move tags. */
export async function copyOrigin(base: Origin, t?: Pick<TestContext, "after" | "signal">): Promise<Origin> {
  const dir = join(mkdtempSync(join(tmpdir(), "fdep-origin-copy-")), "repo");
  cpSync(base.repo.dir, dir, { recursive: true });
  const repo: OriginRepo = {
    dir,
    async commit(files, message = "change") {
      for (const [path, f] of Object.entries(files)) {
        const abs = join(dir, path);
        rmSync(abs, { force: true, recursive: true });
        if (f === null) continue;
        mkdirSync(dirname(abs), { recursive: true });
        if (typeof f === "string") writeFileSync(abs, f);
        else if ("exec" in f) writeFileSync(abs, f.exec, { mode: 0o755 });
      }
      await git(["add", "-A"], dir);
      await git(["commit", "--quiet", "--allow-empty", "-m", message], dir);
      return git(["rev-parse", "HEAD"], dir);
    },
  };
  const gh = await FakeGitHub.start(dir, "owner/fushi", t);
  return { repo, c: base.c, gh };
}

export interface Run {
  code: number | null;
  out: string;
  err: string;
}

export interface World {
  t: string;
  home: string;
  app: string;
  state: string;
  registry: string;
  env: Record<string, string>;
  run(args: string[], extra?: Record<string, string>): Promise<Run>;
  /** tools/github-release.ts, as the script runs it. */
  tool(args: string[], extra?: Record<string, string>): Promise<Run>;
  prepareJson(tag: string, extra?: Record<string, string>): Promise<Run & { j: Record<string, unknown> }>;
  sql(text: string): Promise<string>;
  current(): string;
  log(name: string): string[];
}

export async function makeWorld(origin: Origin): Promise<World> {
  const t = mkdtempSync(join(tmpdir(), "fdep-"));
  const home = join(t, "home", ".fushi");
  const bin = join(t, "bin");
  const state = join(t, "state");
  for (const d of [bin, state, join(home, "registry")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "launchctl"), FAKE_LAUNCHCTL, { mode: 0o755 });
  writeFileSync(join(bin, "pnpm"), FAKE_PNPM, { mode: 0o755 });
  writeFileSync(join(bin, "launcher.mjs"), FAKE_LAUNCHER);
  const registry = join(home, "registry", "fushi.sqlite");
  const env = {
    HOME: join(t, "home"),
    FUSHI_HOME: home,
    FUSHI_NODE: process.execPath,
    FUSHI_PNPM: join(bin, "pnpm"),
    FUSHI_LAUNCHCTL: join(bin, "launchctl"),
    FUSHI_SQLITE3: SQLITE,
    FUSHI_WAIT_SECONDS: "20",
    // A look every 50 ms, not every second: the fakes answer at once, so waits end on the next look.
    FUSHI_POLL_SECONDS: "0.05",
    FUSHI_MIN_FREE_GIB: "0.001",
    FAKE_STATE: state,
    FAKE_LAUNCHER: join(bin, "launcher.mjs"),
    FAKE_NODE_BIN: process.execPath,
    FAKE_TRIAL: join(ROOT, "src", "core", "upgrade", "trial.ts"),
    FAKE_FILES: join(ROOT, "src", "core", "upgrade", "files.ts"),
    FUSHI_PLIST: join(t, "fushi.plist"),
    FUSHI_GITHUB_REPO: origin.gh.repo,
    FUSHI_GITHUB_API: origin.gh.api,
    FUSHI_GITHUB_CODELOAD: origin.gh.codeload,
  };
  // The LaunchAgent's plist, with the launcher (`fushi install` writes it).
  writeFileSync(join(t, "fushi.plist"), "<plist><string>fushid-start</string></plist>\n");
  const w: World = {
    t,
    home,
    app: join(home, "app"),
    state,
    registry,
    env,
    run: (args, extra = {}) => sh(t, ["/bin/bash", SCRIPT, ...args], { ...env, ...extra }),
    tool: (args, extra = {}) =>
      sh(t, [process.execPath, join(ROOT, "tools", "github-release.ts"), ...args], { ...env, ...extra }),
    async prepareJson(tag, extra = {}) {
      const r = await w.run(["prepare", "--json", tag], extra);
      const lines = r.out.trim().split("\n");
      assert.equal(lines.length, 1, `one JSON line on stdout: ${r.out}`);
      return { ...r, j: JSON.parse(lines[0] as string) };
    },
    async sql(text) {
      const r = await sh(t, [SQLITE, registry, text]);
      assert.equal(r.code, 0, r.err);
      return r.out.trim();
    },
    current: () => basename(readlinkSync(join(home, "app", "current"))),
    log: (name) => {
      const f = join(state, name);
      return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
    },
  };
  // fushid's registry, with the release_tags ledger (migration 19) a scan sights tags into.
  const initDb = new DatabaseSync(registry);
  initDb.exec(
    "CREATE TABLE release_tags (tag TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, first_seen_at TEXT NOT NULL, moved_to TEXT, moved_seen_at TEXT);",
  );
  initDb.close();
  return w;
}

export const slots = (w: World) => readdirSync(w.app).filter((d) => /^[0-9a-f]{12}$/.test(d));

/** fushid installed and running `tag`'s slot, made by a deploy before install. */
export async function liveOn(w: World, tag: string): Promise<void> {
  const r = await w.run([tag]);
  assert.equal(r.code, 0, r.err);
  writeFileSync(join(w.state, "installed"), "");
  const k = await sh(w.t, ["/bin/bash", w.env.FUSHI_LAUNCHCTL as string, "kickstart", "gui/501/x"], w.env);
  assert.equal(k.code, 0, k.err);
  rmSync(join(w.state, "cli.log"), { force: true });
  rmSync(join(w.state, "launchctl.log"), { force: true });
}
