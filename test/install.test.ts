// T16 install, uninstall, shutdown, restart (walkthrough launchagent.md journeys a, c, g, h; tasks.md T16
// acceptance "restarts after a crash and after login": `RunAtLoad` and `KeepAlive {SuccessfulExit:
// false}` in the plist). A fake `launchctl` in a temp HOME; a real console socket stands in for fushid.
// Homes are short paths under the test's TMPDIR: a unix socket path must stay under 104 bytes.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import type { Env } from "../src/cli/context.ts";
import {
  exitMeaning,
  type JobState,
  LAUNCHD_PATH,
  lastExitWords,
  parsePrint,
  pathLine,
  plistFile,
  type RunResult,
  renderLauncher,
  renderPlist,
  renderShim,
  SHIM_MARKER,
  type System,
  shimFile,
  stableNode,
} from "../src/cli/launchd.ts";
import { run } from "../src/cli/main.ts";
import { type Paths, resolvePaths } from "../src/core/config/load.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { wireConsole } from "../src/daemon/console.ts";
import { Daemon } from "../src/daemon/lifecycle.ts";
import { FAST, FakeIo } from "./support/cli-world.ts";

let n = 0;
function home(): string {
  const h = join(tmpdir(), `h${++n}`);
  mkdirSync(h, { recursive: true });
  return h;
}

/** A live slot: `~/.fushi/app/<sha>/src/daemon/main.ts` and `current` pointing at it. */
function liveCode(fushiHome: string): void {
  const slot = join(fushiHome, "app", "0123456789ab");
  mkdirSync(join(slot, "src", "daemon"), { recursive: true });
  writeFileSync(join(slot, "src", "daemon", "main.ts"), "// slot\n");
  symlinkSync(slot, join(fushiHome, "app", "current"));
}

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => {
  for (const s of servers) await s.close();
});

/** A console on `paths.socketFile` answering like fushid; `daemon.shutdown` closes it. */
async function serve(
  paths: Paths,
  supervisor: "launchd" | "manual",
  o: { pid?: number; env?: () => import("../src/core/process/envreport.ts").EnvReport } = {},
) {
  const env = o.env;
  const db = openRegistry(paths.registryFile);
  let shuttingDown = false;
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= daemon.stop().then(() => db.close());
    return closed;
  };
  const wired = wireConsole({
    paths,
    db,
    serverVersion: "0.1.0",
    supervisor,
    ...(o.pid ? { pid: o.pid } : {}),
    commit: "0123456789ab",
    daemon: () => daemon,
    helloTimeoutMs: 0,
    ...(env ? { env: () => ({ ...env(), capturedAt: env().capturedAt ?? "2026-11-15T10:00:00.000Z" }) } : {}),
    shutdown: {
      active: () => shuttingDown,
      request: () => {
        shuttingDown = true;
        setTimeout(() => void close(), 20);
        return { deadline: new Date(Date.now() + 15_000).toISOString() };
      },
    },
  });
  const daemon = new Daemon({ console: wired.server, adapters: [], loadSecrets: () => undefined });
  await daemon.start();
  const handle = { close, up: () => closed === undefined };
  servers.push(handle);
  return handle;
}

/**
 * A fushid from before T16 on `socket`: it answers hello, its `daemon.status` lacks `pid` and
 * `supervisor`, it has no `daemon.shutdown`; SIGTERM (through the fake system) stops it.
 */
async function oldFushid(socket: string) {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const conns = new Set<Socket>();
  const server = createServer((c) => {
    conns.add(c);
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const m = JSON.parse(buf.slice(0, i)) as { type: string; id?: string; method?: string };
        buf = buf.slice(i + 1);
        const send = (x: unknown) => c.write(`${JSON.stringify(x)}\n`);
        if (m.type === "hello")
          send({
            type: "welcome",
            protocolVersion: 1,
            serverVersion: "0.0.0",
            methods: ["daemon.status"],
            events: [],
          });
        else if (m.method === "daemon.status")
          send({
            type: "response",
            id: m.id,
            ok: true,
            result: {
              serverVersion: "0.0.0",
              persona: "fushi",
              startedAt: "2026-11-15T09:00:00.000Z",
              state: "running",
              stopped: false,
              limited: false,
              adapters: [{ name: "lark", connected: true, missingSecrets: [] }],
              sessions: { active: 0, stopped: 0 },
              approvalsPending: 0,
              arrivedWhileStopped: 0,
              headSeq: 1,
            },
          });
        else
          send({
            type: "response",
            id: m.id,
            ok: false,
            error: { code: "unavailable", message: `${m.method} is not available yet`, retryable: false },
          });
      }
    });
    c.on("close", () => conns.delete(c));
  });
  await new Promise<void>((r) => server.listen(socket, r));
  let up = true;
  const close = async () => {
    if (!up) return;
    up = false;
    for (const c of conns) c.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(socket, { force: true });
  };
  servers.push({ close });
  return { close, up: () => up };
}

/** A checkout `ps` would show fushid running from (its package.json names FUSHI). */
function checkout(h: string, name: string): string {
  const root = join(h, name);
  mkdirSync(join(root, "src", "daemon"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{ "name": "fushi" }\n');
  return root;
}

interface FakeProcess {
  args: string;
  cwd: string;
  up: () => boolean;
  /** What SIGTERM does; without it the process ignores it. */
  term?: () => Promise<void>;
}

class FakeLaunchd {
  loaded = false;
  pid: number | undefined;
  lastExit = 0;
  readonly calls: string[][] = [];
  /** `ps` and `lsof` see these. */
  readonly procs = new Map<number, FakeProcess>();
  readonly signals: Array<[number, string]> = [];
  /** After a bootout, launchd still holds the job for this many `print`s; a bootstrap meanwhile fails 5. */
  teardownPrints = 0;
  #tearing = 0;
  /** This many bootstraps fail with 5 whatever. */
  failBootstraps = 0;
  /** The old process is still there for this many `print`s (fushid exiting after its socket closed). */
  lingerPrints = 0;
  /** What `bootstrap` and `kickstart` start (a console standing in for fushid). */
  start?: () => Promise<unknown>;
  stop?: () => Promise<unknown>;

  async run(argv: readonly string[]): Promise<RunResult> {
    this.calls.push([...argv]);
    const [cmd, sub] = argv;
    if (cmd === "plutil") return { code: 0, stdout: `${argv[2]}: OK\n`, stderr: "" };
    if (cmd === "ps")
      return {
        code: 0,
        stdout: [...this.procs]
          .filter(([, p]) => p.up())
          .map(([pid, p]) => `${String(pid).padStart(5)} ${p.args}\n`)
          .join(""),
        stderr: "",
      };
    if (cmd === "lsof") {
      const p = this.procs.get(Number(argv[3]));
      return p
        ? { code: 0, stdout: `p${argv[3]}\nfcwd\nn${p.cwd}\n`, stderr: "" }
        : { code: 1, stdout: "", stderr: "" };
    }
    if (cmd !== "launchctl") return { code: 127, stdout: "", stderr: "unknown" };
    switch (sub) {
      case "print":
        if (this.lingerPrints > 0 && --this.lingerPrints === 0) this.pid = undefined;
        if (this.#tearing > 0) {
          this.#tearing--;
          return { code: 0, stdout: `${argv[2]} = {\n\tstate = not running\n}\n`, stderr: "" };
        }
        if (!this.loaded) return { code: 113, stdout: "", stderr: "Could not find service" };
        return {
          code: 0,
          stdout: `${argv[2]} = {\n\tstate = ${this.pid ? "running" : "not running"}\n${this.pid ? `\tpid = ${this.pid}\n` : ""}\tlast exit code = ${this.lastExit}\n}\n`,
          stderr: "",
        };
      case "bootstrap":
        if (this.#tearing > 0 || this.failBootstraps > 0) {
          if (this.failBootstraps > 0) this.failBootstraps--;
          return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        }
        this.loaded = true;
        this.pid = 4711;
        await this.start?.();
        return { code: 0, stdout: "", stderr: "" };
      case "kickstart":
        // Like launchd: without -k, a job whose process still runs is left alone.
        if (this.pid !== undefined && !argv.includes("-k")) return { code: 0, stdout: "", stderr: "" };
        this.lingerPrints = 0;
        this.pid = 4712;
        await this.start?.();
        return { code: 0, stdout: "", stderr: "" };
      case "bootout":
        this.loaded = false;
        this.pid = undefined;
        this.#tearing = this.teardownPrints;
        await this.stop?.();
        return { code: 0, stdout: "", stderr: "" };
      default:
        return { code: 0, stdout: "", stderr: "" };
    }
  }
}

function system(
  h: string,
  ld: FakeLaunchd,
  env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: "/opt/homebrew/bin/fish" },
): System {
  return {
    home: h,
    uid: 501,
    node: "/opt/homebrew/bin/node",
    env,
    platform: "darwin",
    run: (argv) => ld.run(argv),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    kill: (pid, signal) => {
      ld.signals.push([pid, signal]);
      const p = ld.procs.get(pid);
      if (!p?.up()) return false;
      void p.term?.();
      return true;
    },
    alive: (pid) => ld.procs.get(pid)?.up() ?? false,
  };
}

function cliEnv(
  h: string,
  ld: FakeLaunchd,
  o: { sysEnv?: NodeJS.ProcessEnv } = {},
): { env: Env; io: FakeIo; paths: Paths } {
  const paths = resolvePaths(join(h, ".fushi"), "fushi");
  const io = new FakeIo();
  return {
    io,
    paths,
    env: {
      io,
      paths,
      version: "0.1.0",
      client: FAST,
      waitMs: 3000,
      system: system(h, ld, o.sysEnv),
      runtime: {
        home: paths.home,
        persona: "fushi",
        socketFile: paths.socketFile,
        registryFile: paths.registryFile,
      },
    },
  };
}

describe("the plist and the shim", () => {
  it("names node by a path that survives upgrades (live bug: the plist named a versioned Cellar path)", () => {
    const root = join(tmpdir(), `fushi-node-${process.pid}-${Date.now()}`);
    const cellar = join(root, "Cellar/node/26.11.0/bin");
    const bin = join(root, "bin");
    mkdirSync(cellar, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(cellar, "node"), "");
    symlinkSync(join(cellar, "node"), join(bin, "node"));
    assert.equal(stableNode(join(cellar, "node"), `/usr/bin:${bin}`), join(bin, "node"));
    // No link to it on PATH: the running binary's own path.
    assert.equal(stableNode(join(cellar, "node"), "/usr/bin"), join(cellar, "node"));
    assert.equal(stableNode("/nope/node", bin), "/nope/node");
  });

  it("keeps fushid alive after a crash, starts it at login, leaves a clean exit down; no secrets", async () => {
    const plist = renderPlist({
      persona: "fushi",
      node: "/opt/homebrew/bin/node",
      fushiHome: "/Users/o/.fushi",
    });
    for (const want of [
      "<key>Label</key>\n  <string>fushi.fushid.fushi</string>",
      "<key>ProgramArguments</key>\n  <array>\n    <string>/bin/sh</string>\n    <string>-c</string>",
      "<string>fushid-start</string>\n  </array>",
      "app='/Users/o/.fushi/app'",
      "exec '/opt/homebrew/bin/node' &quot;$slot/src/daemon/main.ts&quot;",
      "<key>WorkingDirectory</key>\n  <string>/Users/o/.fushi/app</string>",
      `<key>PATH</key>\n    <string>${LAUNCHD_PATH}</string>`,
      "<key>RunAtLoad</key>\n  <true/>",
      "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>",
      "<key>ThrottleInterval</key>\n  <integer>30</integer>",
      "<key>ExitTimeOut</key>\n  <integer>20</integer>",
      "<string>/Users/o/.fushi/logs/fushid.out.log</string>",
      "<string>/Users/o/.fushi/logs/fushid.err.log</string>",
      "<key>Umask</key>\n  <integer>63</integer>",
      "<key>LimitLoadToSessionType</key>\n  <string>Aqua</string>",
    ])
      assert.ok(plist.includes(want), want);
    assert.doesNotMatch(plist, /FUSHI_HOME|SECRET|TOKEN/);
    assert.match(
      renderPlist({ persona: "fushi", node: "/n", fushiHome: "/x", fushiHomeOverride: "/x" }),
      /<key>FUSHI_HOME<\/key>\n {4}<string>\/x<\/string>/,
    );
    if (process.platform === "darwin" && existsSync("/usr/bin/plutil")) {
      const f = join(home(), "p.plist");
      writeFileSync(f, plist);
      const r = await spawnProcess(["/usr/bin/plutil", "-lint", f], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 10_000,
      });
      assert.equal(r.exitCode, 0, r.stdout.text);
    }
  });

  it("the launcher consumes next once and runs that slot; otherwise current; a missing slot exits 78", async () => {
    const h = mkdtempSync(join(tmpdir(), "fushi-launcher-"));
    const app = join(h, "app");
    const slot = (name: string, broken = false) => {
      const d = join(app, name);
      if (!broken) {
        mkdirSync(join(d, "src", "daemon"), { recursive: true });
        writeFileSync(
          join(d, "src", "daemon", "main.ts"),
          `console.log(JSON.stringify({ slot: ${JSON.stringify(name)}, cwd: process.cwd(), via: process.env.FUSHI_START_VIA }));\n`,
        );
      }
      return d;
    };
    const launcher = renderLauncher(process.execPath, h);
    const start = async () => {
      const r = await spawnProcess(["/bin/sh", "-c", launcher, "fushid-start"], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 20_000,
      });
      return {
        code: r.exitCode,
        out: r.stdout.text.trim() ? (JSON.parse(r.stdout.text) as { slot: string; via: string }) : undefined,
        err: r.stderr.text,
      };
    };
    const old = slot("aaaaaaaaaaaa");
    const fresh = slot("bbbbbbbbbbbb");
    // No current at all: refused, 78.
    mkdirSync(app, { recursive: true });
    assert.equal((await start()).code, 78);
    symlinkSync(old, join(app, "current"));
    let r = await start();
    assert.deepEqual([r.code, r.out?.slot, r.out?.via], [0, "aaaaaaaaaaaa", "current"]);
    assert.match(r.err, /fushid-start: \S+ current .*aaaaaaaaaaaa/);
    // next: used once, renamed to next.used before it runs; a leftover next.used is replaced, not followed.
    symlinkSync(old, join(app, "next.used"));
    symlinkSync(fresh, join(app, "next"));
    r = await start();
    assert.deepEqual([r.code, r.out?.slot, r.out?.via], [0, "bbbbbbbbbbbb", "next"]);
    assert.match(r.err, /trying next .*bbbbbbbbbbbb/);
    assert.equal(existsSync(join(app, "next")), false);
    assert.equal(readlinkSync(join(app, "next.used")), fresh);
    assert.equal(existsSync(join(old, "bbbbbbbbbbbb")), false, "mv didn't follow the old next.used");
    r = await start();
    assert.equal(r.out?.slot, "aaaaaaaaaaaa", "the next start is current again");
    // next pointing at a missing folder: one exit 78 (consumed), then current.
    symlinkSync(join(app, "cccccccccccc"), join(app, "next"));
    assert.equal((await start()).code, 78);
    assert.equal(existsSync(join(app, "next")), false);
    assert.equal((await start()).out?.slot, "aaaaaaaaaaaa");
    // A relative link names a folder in the app folder: still run by its absolute path.
    symlinkSync("bbbbbbbbbbbb", join(app, "next"));
    r = await start();
    assert.deepEqual([r.code, r.out?.slot, r.out?.via], [0, "bbbbbbbbbbbb", "next"]);
    // Paths with a quote and spaces survive the shell.
    const odd = join(h, "it's here");
    mkdirSync(join(odd, "app"), { recursive: true });
    const L = renderLauncher(process.execPath, odd);
    assert.ok(L.includes("app='"));
    const q = await spawnProcess(["/bin/sh", "-n", "-c", L], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 10_000,
    });
    assert.equal(q.exitCode, 0, q.stderr.text);
  });

  it("the shim is a /bin/sh script that execs node on the live CLI with its arguments", async () => {
    const h = home();
    const f = join(h, "fushi");
    writeFileSync(f, renderShim("/bin/echo", "/Users/o/.fushi"), { mode: 0o755 });
    assert.ok(readFileSync(f, "utf8").includes(SHIM_MARKER));
    const r = await spawnProcess(["/bin/sh", f, "status", "it's"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 10_000,
    });
    assert.equal(r.stdout.text, "/Users/o/.fushi/app/current/src/cli/main.ts status it's\n");
  });

  it("the PATH line for the owner's shell, and launchctl print", () => {
    assert.equal(pathLine("/opt/homebrew/bin/fish"), "fish_add_path ~/.local/bin");
    assert.match(pathLine("/bin/zsh"), />> ~\/\.zshrc$/);
    assert.match(pathLine("/bin/bash"), />> ~\/\.bash_profile$/);
    const st: JobState = parsePrint(0, "x = {\n\tstate = running\n\tpid = 42\n\tlast exit code = 70\n}\n");
    assert.deepEqual(st, { loaded: true, pid: 42, lastExit: 70, state: "running" });
    assert.deepEqual(parsePrint(113, ""), { loaded: false });
  });
});

describe("fushi install", () => {
  it("refuses without live code: a deploy comes first", async () => {
    const h = home();
    const { env, io } = cliEnv(h, new FakeLaunchd());
    assert.equal(await run(["install", "--yes"], env), 1);
    assert.match(io.errLines.join("\n"), /No live code at .*: run tools\/deploy-live.sh <tag> first/);
  });

  it("shows the plist, writes it and the shim, loads it, waits for fushid; twice changes nothing", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { env, io, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    let server: Awaited<ReturnType<typeof serve>> | undefined;
    ld.start = async () => {
      server = await serve(paths, "launchd", { pid: 4711 });
    };
    assert.equal(await run(["install", "--yes"], env), 0, io.errLines.join("\n"));
    const file = plistFile(h, "fushi");
    assert.equal(
      readFileSync(file, "utf8"),
      renderPlist({ persona: "fushi", node: "/opt/homebrew/bin/node", fushiHome: paths.home }),
    );
    assert.ok(
      io.outLines.some((l) => l.includes("<key>KeepAlive</key>")),
      "the plist is shown",
    );
    assert.equal(statSync(shimFile(h)).mode & 0o777, 0o755);
    assert.ok(existsSync(join(paths.home, "logs")));
    assert.deepEqual(
      ld.calls.map((c) => `${c[0]} ${c[1]}`),
      [
        "launchctl print",
        "ps -x",
        "launchctl print",
        "plutil -lint",
        "launchctl enable",
        "launchctl bootstrap",
        "launchctl print",
      ],
    );
    assert.ok(
      io.outLines.some((l) => /^Installed: fushid 0\.1\.0 0123456789ab, pid \d+, running\.$/.test(l)),
    );
    assert.ok(io.outLines.some((l) => l.endsWith("fish_add_path ~/.local/bin")));

    const again = cliEnv(h, ld, { sysEnv: { PATH: `${join(h, ".local", "bin")}:/usr/bin` } });
    assert.equal(await run(["install"], again.env), 0);
    assert.deepEqual(again.io.outLines, ["Already installed: fushi.fushid.fushi, pid 4711."]);
    assert.equal(ld.calls.filter((c) => c[1] === "bootstrap").length, 1);
    await server?.close();
  });

  it("moves ~/fushi to ~/.fushi once: refuses while fushid runs by hand unless --take-over", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { env, io, paths } = cliEnv(h, ld);
    const old = resolvePaths(join(h, "fushi"), "fushi");
    mkdirSync(old.personaDir, { recursive: true });
    writeFileSync(old.aclFile, "owner: { id: 'lark:o', tenantId: 'lark:t' }\nchats: []\n");
    writeFileSync(old.personaConfigFile, "process: { path: [~/fushi/bin] }\n");
    const byHand = await serve(old, "manual", { pid: 55119 });
    ld.procs.set(55119, { args: "node src/daemon/main.ts", cwd: checkout(h, "live"), up: byHand.up });
    liveCode(paths.home);
    ld.start = async () => {
      await serve(paths, "launchd", { pid: 4711 });
    };
    assert.equal(await run(["install", "--yes"], env), 1);
    assert.match(io.errLines.join("\n"), /fushid runs outside launchd: pid 55119 \(.*live\)\. Stop it/);
    assert.ok(existsSync(old.personaDir), "nothing moved");

    const take = cliEnv(h, ld);
    assert.equal(await run(["install", "--yes", "--take-over"], take.env), 0, take.io.errLines.join("\n"));
    assert.equal(byHand.up(), false, "the hand-run fushid took the shutdown");
    assert.deepEqual(ld.signals, [], "it took daemon.shutdown: no signal needed");
    const out = take.io.outLines.join("\n");
    assert.match(out, /Shutting down pid 55119/);
    assert.match(out, /Moved .*fushi to .*\.fushi: personas, registry, run\./);
    assert.match(out, /Idle sessions start fresh/);
    assert.match(out, /Still names ~\/fushi: .*config\.yaml/);
    assert.ok(!existsSync(join(h, "fushi")), "the old home is gone");
    assert.ok(existsSync(paths.aclFile));
    assert.ok(existsSync(paths.registryFile));
  });

  it("live bug: a pre-T16 fushid on ~/fushi's socket (no pid in its status, no daemon.shutdown) is found and stopped", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const old = resolvePaths(join(h, "fushi"), "fushi");
    mkdirSync(old.personaDir, { recursive: true });
    const oldOne = await oldFushid(old.socketFile);
    ld.procs.set(55119, {
      args: "node src/daemon/main.ts",
      cwd: checkout(h, "fushi-live"),
      up: oldOne.up,
      term: () => oldOne.close(),
    });
    const { env, io, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    ld.start = async () => {
      await serve(paths, "launchd", { pid: 4711 });
    };
    assert.equal(await run(["install", "--yes"], env), 1);
    assert.match(io.errLines.join("\n"), /fushid runs outside launchd: pid 55119 \(.*fushi-live\)/);
    assert.ok(existsSync(old.personaDir), "nothing moved");
    assert.ok(!ld.calls.some((c) => c[1] === "bootstrap"), "nothing loaded");

    const take = cliEnv(h, ld);
    assert.equal(await run(["install", "--yes", "--take-over"], take.env), 0, take.io.errLines.join("\n"));
    assert.deepEqual(ld.signals, [[55119, "SIGTERM"]]);
    assert.match(take.io.outLines.join("\n"), /Shutting down pid 55119 \(.*fushi-live\) with SIGTERM/);
    assert.equal(oldOne.up(), false);
    assert.ok(existsSync(paths.personaDir), "moved after it stopped");
  });

  it("a fushid that won't stop: refused after 25 s, nothing moved, nothing loaded", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const old = resolvePaths(join(h, "fushi"), "fushi");
    mkdirSync(old.personaDir, { recursive: true });
    const stuck = await oldFushid(old.socketFile);
    // Ignores SIGTERM.
    ld.procs.set(55119, { args: "node src/daemon/main.ts", cwd: checkout(h, "live"), up: stuck.up });
    const { env, io, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    assert.equal(await run(["install", "--yes", "--take-over"], env), 1);
    assert.match(
      io.errLines.join("\n"),
      /Still running after 25 s: pid 55119 .*Nothing moved, nothing loaded: stop it by hand \(kill 55119\)/,
    );
    assert.ok(existsSync(old.personaDir));
    assert.ok(!existsSync(plistFile(h, "fushi")));
    assert.ok(!ld.calls.some((c) => c[1] === "bootstrap"));
  });

  it("a fushid by hand on the new home's socket is refused too; launchd's own is not", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { env, io, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    const byHand = await serve(paths, "manual", { pid: 60001 });
    assert.equal(await run(["install", "--yes"], env), 1);
    assert.match(io.errLines.join("\n"), /fushid runs outside launchd: pid 60001/);
    await byHand.close();
    // A process by hand that answers on no socket (e.g. another FUSHI home) counts as well.
    ld.procs.set(60002, { args: "/opt/homebrew/bin/node /x/src/daemon/main.ts", cwd: "/", up: () => true });
    const other = checkout(h, "elsewhere");
    ld.procs.set(60003, { args: `node ${join(other, "src/daemon/main.ts")}`, cwd: "/", up: () => true });
    const again = cliEnv(h, ld);
    assert.equal(await run(["install", "--yes"], again.env), 1);
    assert.match(again.io.errLines.join("\n"), /pid 60003 \(.*elsewhere\)/);
    assert.doesNotMatch(again.io.errLines.join("\n"), /60002/, "not a FUSHI checkout: left alone");
  });

  it("never overwrites: both homes holding the same entry moves nothing", async () => {
    const h = home();
    const { env, io, paths } = cliEnv(h, new FakeLaunchd());
    mkdirSync(join(h, "fushi", "personas", "fushi"), { recursive: true });
    mkdirSync(paths.personaDir, { recursive: true });
    liveCode(paths.home);
    assert.equal(await run(["install", "--yes"], env), 1);
    assert.match(io.errLines.join("\n"), /have personas: nothing moved/);
    assert.ok(existsSync(join(h, "fushi", "personas", "fushi")));
  });
});

describe("fushi uninstall, shutdown, restart, status", () => {
  it("uninstall unloads and removes the plist and FUSHI's shim only; twice: not installed", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { env, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    let server: Awaited<ReturnType<typeof serve>> | undefined;
    ld.start = async () => {
      server = await serve(paths, "launchd", { pid: 4711 });
    };
    ld.stop = async () => server?.close();
    await run(["install", "--yes"], env);
    const u = cliEnv(h, ld);
    assert.equal(await run(["uninstall", "--yes"], u.env), 0);
    assert.ok(!existsSync(plistFile(h, "fushi")));
    assert.ok(!existsSync(shimFile(h)));
    assert.ok(ld.calls.some((c) => c[1] === "bootout"));
    assert.ok(existsSync(paths.home), "~/.fushi stays");
    const twice = cliEnv(h, ld);
    assert.equal(await run(["uninstall", "--yes"], twice.env), 0);
    assert.deepEqual(twice.io.outLines, ["Not installed."]);
    // Someone else's ~/.local/bin/fushi is never removed.
    mkdirSync(join(h, ".local", "bin"), { recursive: true });
    writeFileSync(shimFile(h), "#!/bin/sh\necho mine\n");
    await run(["uninstall", "--yes"], cliEnv(h, ld).env);
    assert.ok(existsSync(shimFile(h)));
  });

  it("shutdown is clean and launchd leaves it down; restart kickstarts it; status shows launchd", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { paths } = cliEnv(h, ld);
    ld.loaded = true;
    ld.pid = 4711;
    ld.start = async () => {
      await serve(paths, "launchd");
    };
    await serve(paths, "launchd");
    const st = cliEnv(h, ld);
    assert.equal(await run(["status"], st.env), 0);
    assert.ok(
      st.io.outLines.includes(`Process: pid ${process.pid}, run by launchd`),
      st.io.outLines.join("\n"),
    );
    assert.ok(st.io.outLines.includes("launchd: fushi.fushid.fushi loaded · pid 4711 · last exit 0"));

    const sd = cliEnv(h, ld);
    ld.lingerPrints = 1; // the process exits with its console
    assert.equal(await run(["shutdown"], sd.env), 0, sd.io.errLines.join("\n"));
    assert.match(sd.io.outLines[0] ?? "", /^Shut down \(pid \d+\)\. launchd leaves it down/);
    const down = cliEnv(h, ld);
    ld.pid = undefined;
    ld.lastExit = 0;
    assert.equal(await run(["status"], down.env), 3);
    assert.deepEqual(down.io.outLines, ["launchd: fushi.fushid.fushi loaded · not running · last exit 0"]);

    const rs = cliEnv(h, ld);
    assert.equal(await run(["restart"], rs.env), 0, rs.io.errLines.join("\n"));
    assert.match(rs.io.outLines[0] ?? "", /^Restarted: pid \d+, commit 0123456789ab, running\.$/);
    assert.ok(ld.calls.some((c) => c[1] === "kickstart" && c[2] === "gui/501/fushi.fushid.fushi"));
    ld.lingerPrints = 1;
    await run(["shutdown"], cliEnv(h, ld).env);
  });

  it("restart waits for the old process to exit before the kickstart (a kickstart meanwhile is a no-op)", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { paths } = cliEnv(h, ld);
    ld.loaded = true;
    ld.pid = 4711;
    let server: Awaited<ReturnType<typeof serve>> | undefined;
    ld.start = async () => {
      server = await serve(paths, "launchd");
    };
    server = await serve(paths, "launchd");
    // The socket closes on shutdown, but launchd still shows the old pid for a few prints.
    ld.lingerPrints = 4;
    const rs = cliEnv(h, ld);
    assert.equal(await run(["restart"], rs.env), 0, rs.io.errLines.join("\n"));
    assert.equal(ld.pid, 4712);
    const kick = ld.calls.findIndex((c) => c[1] === "kickstart");
    const prints = ld.calls.slice(0, kick).filter((c) => c[1] === "print").length;
    assert.ok(prints >= 4, `kickstart came after ${prints} prints`);
    await server?.close();
  });

  it("shutdown waits until launchd shows no process", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { paths } = cliEnv(h, ld);
    ld.loaded = true;
    ld.pid = 4711;
    await serve(paths, "launchd");
    ld.lingerPrints = 3;
    const sd = cliEnv(h, ld);
    assert.equal(await run(["shutdown"], sd.env), 0, sd.io.errLines.join("\n"));
    assert.equal(ld.pid, undefined);
  });

  it("restart refuses when fushid isn't a LaunchAgent", async () => {
    const h = home();
    const { env, io } = cliEnv(h, new FakeLaunchd());
    assert.equal(await run(["restart"], env), 1);
    assert.match(io.errLines[0] ?? "", /isn't installed as a LaunchAgent/);
  });
});

describe("fushi env", () => {
  it("lists what each profile gets and what was dropped, with reasons: names only", async () => {
    const h = home();
    const ld = new FakeLaunchd();
    const { paths } = cliEnv(h, ld);
    const server = await serve(paths, "launchd", {
      env: () => ({
        shell: "/bin/zsh",
        capturedAt: "2026-11-15T10:00:00.000Z",
        profiles: { owner: ["GOPATH", "PATH"], coding: ["GOPATH", "PATH"], group: ["PATH"] },
        dropped: [{ name: "GITHUB_TOKEN", reason: "secret-like name" }],
      }),
    });
    const c = cliEnv(h, ld);
    assert.equal(await run(["env"], c.env), 0, c.io.errLines.join("\n"));
    const text = c.io.outLines.join("\n");
    assert.match(text, /^Shell: \/bin\/zsh \(captured /);
    assert.match(text, /Owner sessions get 2: GOPATH, PATH/);
    assert.match(text, /- GITHUB_TOKEN: secret-like name/);
    const j = cliEnv(h, ld);
    assert.equal(await run(["env", "--json"], j.env), 0);
    assert.equal(JSON.parse(j.io.outLines[0] ?? "{}").dropped[0].name, "GITHUB_TOKEN");
    await server.close();
  });
});

describe("re-install with a changed plist (live bug: unloaded, never loaded again)", () => {
  async function installed(o: { teardownPrints?: number; failBootstraps?: number }) {
    const h = home();
    const ld = new FakeLaunchd();
    const { paths } = cliEnv(h, ld);
    liveCode(paths.home);
    let server: Awaited<ReturnType<typeof serve>> | undefined;
    ld.start = async () => {
      server = await serve(paths, "launchd", { pid: 4711 });
    };
    ld.stop = async () => server?.close();
    // Installed earlier with an older plist (another node path), and running.
    mkdirSync(dirname(plistFile(h, "fushi")), { recursive: true });
    writeFileSync(
      plistFile(h, "fushi"),
      renderPlist({ persona: "fushi", node: "/old/node", fushiHome: paths.home }),
    );
    ld.loaded = true;
    ld.pid = 4711;
    await ld.start();
    ld.teardownPrints = o.teardownPrints ?? 0;
    ld.failBootstraps = o.failBootstraps ?? 0;
    return { h, ld, ...cliEnv(h, ld) };
  }

  it("waits until launchd has let go of the old job before bootstrap (5: Input/output error meanwhile)", async () => {
    const t = await installed({ teardownPrints: 4 });
    assert.equal(await run(["install", "--yes"], t.env), 0, t.io.errLines.join("\n"));
    const seq = t.ld.calls.map((c) => `${c[1]}`).filter((c) => c !== "-lint" && c !== "-x");
    const out = seq.indexOf("bootout");
    const boot = seq.indexOf("bootstrap");
    assert.ok(out >= 0 && boot > out);
    assert.ok(
      seq.slice(out + 1, boot).filter((c) => c === "print").length >= 5,
      `print until gone before bootstrap: ${seq.join(" ")}`,
    );
    assert.equal(t.ld.loaded, true);
    assert.equal(t.ld.calls.filter((c) => c[1] === "bootstrap").length, 1, "no failed bootstrap");
    assert.match(t.io.outLines.join("\n"), /Installed: fushid 0\.1\.0 0123456789ab, pid 4711, running\./);
  });

  it("retries a bootstrap that fails, and loads it", async () => {
    const t = await installed({ failBootstraps: 2 });
    assert.equal(await run(["install", "--yes"], t.env), 0, t.io.errLines.join("\n"));
    assert.equal(t.ld.calls.filter((c) => c[1] === "bootstrap").length, 3);
    assert.equal(t.ld.loaded, true);
  });

  it("never leaves it unloaded silently: the launchctl error and the command to load it", async () => {
    const t = await installed({ failBootstraps: 99 });
    assert.equal(await run(["install", "--yes"], t.env), 1);
    const err = t.io.errLines.join("\n");
    assert.match(err, /launchctl bootstrap failed 5 times: Bootstrap failed: 5: Input\/output error/);
    assert.match(
      err,
      /fushid is NOT loaded now\. Load it with: launchctl bootstrap gui\/501 .*fushi\.fushid\.fushi\.plist/,
    );
  });
});

describe("a second fushid", () => {
  it("fushi doctor fails on a fushid process besides launchd's", async () => {
    const { launchdChecks } = await import("../src/cli/doctor.ts");
    const h = home();
    const ld = new FakeLaunchd();
    const { env, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    ld.loaded = true;
    ld.pid = 4711;
    const slot = checkout(h, "slot");
    ld.procs.set(4711, {
      args: `/opt/homebrew/bin/node ${join(slot, "src/daemon/main.ts")}`,
      cwd: "/",
      up: () => true,
    });
    ld.procs.set(55119, { args: "node src/daemon/main.ts", cwd: checkout(h, "fushi-live"), up: () => true });
    ld.procs.set(55120, { args: "node src/daemon/main.ts --check", cwd: checkout(h, "dev"), up: () => true });
    const checks = await launchdChecks(env);
    const second = checks.filter((c) => c.name === "second fushid");
    assert.equal(second.length, 1, JSON.stringify(checks));
    assert.equal(second[0]?.level, "FAIL");
    assert.match(
      second[0]?.detail ?? "",
      /^pid 55119 runs from .*fushi-live besides launchd's pid 4711: stop it \(kill 55119\)$/,
    );
  });

  it("parses ps and recognises FUSHI's daemon only", async () => {
    const { parsePs, daemonScript, fushiRoot } = await import("../src/cli/launchd.ts");
    assert.deepEqual(parsePs(" 5243 /opt/homebrew/bin/node /a/src/daemon/main.ts\n  77 -zsh\n"), [
      { pid: 5243, args: "/opt/homebrew/bin/node /a/src/daemon/main.ts" },
      { pid: 77, args: "-zsh" },
    ]);
    assert.equal(daemonScript("node src/daemon/main.ts"), "src/daemon/main.ts");
    assert.equal(daemonScript("node /x/dist/src/daemon/main.js"), "/x/dist/src/daemon/main.js");
    assert.equal(daemonScript("node src/daemon/main.ts --check"), undefined);
    assert.equal(daemonScript("node src/cli/main.ts status"), undefined);
    const h = home();
    const root = checkout(h, "co");
    assert.equal(fushiRoot("src/daemon/main.ts", root), root);
    assert.equal(fushiRoot("src/daemon/main.ts", h), undefined);
  });
});

describe("fushi doctor: the LaunchAgent's last exit", () => {
  it("names each exit code's meaning; 75 is a restart (an upgrade's switch), never a failure", async () => {
    const { lastExitCheck } = await import("../src/cli/doctor.ts");
    const home = "/Users/someone/.fushi";
    assert.deepEqual(lastExitCheck(undefined, home), []);
    assert.deepEqual(lastExitCheck(0, home), [], "a clean exit says nothing");
    assert.deepEqual(lastExitCheck(75, home), [
      {
        name: "LaunchAgent",
        level: "ok",
        detail:
          "last exit 75: a restart (an upgrade's switch, a trial giving up, or fushi shutdown --restart)",
      },
    ]);
    const warn = (code: number) => lastExitCheck(code, home)[0];
    assert.equal(warn(70)?.level, "warn");
    assert.match(
      warn(70)?.detail ?? "",
      /^last exit 70: the shutdown missed its 15 s deadline \(see .*logs\)$/,
    );
    assert.match(
      warn(78)?.detail ?? "",
      /^last exit 78: the start was refused \(config, secrets permissions/,
    );
    assert.match(warn(130)?.detail ?? "", /^last exit 130: a second signal during a shutdown/);
    assert.match(warn(1)?.detail ?? "", /^last exit 1: a crash \(see /);
    assert.deepEqual(
      [0, 1, 70, 75, 78, 130].map((c) => [c, exitMeaning(c).fault]),
      [
        [0, false],
        [1, true],
        [70, true],
        [75, false],
        [78, true],
        [130, true],
      ],
    );
    assert.equal(lastExitWords(0), "last exit 0");
    assert.equal(lastExitWords(75), "last exit 75 (restart)");
    assert.equal(lastExitWords(78), "last exit 78 (start refused)");
    assert.equal(lastExitWords(9), "last exit 9 (crash)");
  });

  it("doctor's LaunchAgent rows after an upgrade's restart: ok, not a warning; status says (restart)", async () => {
    const { launchdChecks } = await import("../src/cli/doctor.ts");
    const h = home();
    const ld = new FakeLaunchd();
    const { env, paths } = cliEnv(h, ld);
    liveCode(paths.home);
    ld.loaded = true;
    ld.pid = 4711;
    ld.lastExit = 75;
    const rows = (await launchdChecks(env)).filter((c) => c.name === "LaunchAgent");
    assert.ok(
      rows.some((r) => r.level === "ok" && r.detail.startsWith("last exit 75: a restart")),
      JSON.stringify(rows),
    );
    assert.equal(
      rows.filter((r) => r.level !== "ok" && r.detail.includes("last exit")).length,
      0,
      JSON.stringify(rows),
    );
    ld.lastExit = 78;
    const refused = (await launchdChecks(env)).filter((c) => c.detail.includes("last exit"));
    assert.equal(refused[0]?.level, "warn");
    // `fushi status` while fushid is down: the launchd line names the code's meaning.
    ld.pid = undefined;
    ld.lastExit = 75;
    const down = cliEnv(h, ld);
    assert.equal(await run(["status"], down.env), 3);
    assert.deepEqual(down.io.outLines, [
      "launchd: fushi.fushid.fushi loaded · not running · last exit 75 (restart)",
    ]);
  });
});
