// What taint changes, the kill (safeguards §4 step 4), against the real Claude Code CLI under the owner
// session's own sandbox: fushid starts the CLI in its own process group (src/runtimes/claude/env.ts
// `claudeCodeSpawner`), but the CLI starts each Bash command in a group of its own, so the restart at the
// mark kills the whole tree (src/core/process/tree.ts `killTree`). A foreground command still running and a
// background Bash task the session started must both be gone after it: nothing the clean process started
// outlives it. `[mac]`: the real CLI and its Seatbelt sandbox.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolvePaths } from "../src/core/config/load.ts";
import { type StreamingChild, spawnProcess } from "../src/core/process/spawn.ts";
import {
  descendants,
  killTree,
  notThatCli,
  parseProcessTable,
  processInfo,
} from "../src/core/process/tree.ts";
import { getSession } from "../src/core/registry/index.ts";
import { bashTmpdir } from "../src/core/sessions/profiles.ts";
import { claudeCodeSpawner } from "../src/runtimes/claude/env.ts";
import { claudeRuntime } from "../src/runtimes/claude/index.ts";
import { sessionOptions } from "../src/runtimes/claude/options.ts";
import { LARK_NEVER } from "./support/modules.ts";
import { realCli, type ScriptedCall, scriptedApi } from "./support/real-cli.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { dm, harness } from "./support/sessions-world.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition never held");
}

describe("what taint changes: the kill [mac]", () => {
  it("[mac] killing the session's process group ends its foreground command and its background task", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "fushi-kill-")));
    const paths = resolvePaths(join(home, ".fushi"));
    const scratch = join(paths.sessionsDir, "s1", "tmp");
    mkdirSync(scratch, { recursive: true });
    const sandbox = sessionOptions(
      {
        profile: "owner",
        outside: false,
        paths,
        scratch,
        emptyCwd: join(home, "cwd"),
        fushiTools: [],
        codeTools: [],
        mcpServer: { type: "stdio", command: "true" },
        hooks: {},
        canUseTool: async () => ({ behavior: "deny", message: "x" }),
        systemPrompt: { type: "preset", preset: "claude_code", append: "", snapshot: true },
        env: {},
        spawn: () => {
          throw new Error("not used");
        },
        abortController: new AbortController(),
        internalHosts: [],
      },
      home,
    ).sandbox;
    const bg = join(scratch, "bg.pid");
    const fg = join(scratch, "fg.pid");
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home };
    let child: StreamingChild | undefined;
    // fushid's own spawner (its process group, its env policy), with the scripted API's variables passed.
    const spawner = (sdk: Parameters<ReturnType<typeof claudeCodeSpawner>>[0]) =>
      claudeCodeSpawner({
        profile: "owner",
        outside: false,
        secrets: new Map(),
        never: LARK_NEVER,
        claudeConfigDir: join(home, ".claude-cfg"),
        baseEnv: {
          ...env,
          ...Object.fromEntries(
            Object.entries(sdk.env).filter(([k]) => /^(ANTHROPIC_|CLAUDE_CODE_DISABLE)/.test(k)),
          ),
        },
        pass: ["ANTHROPIC_API_KEY"],
        onSpawn: (c) => {
          child = c;
        },
      })(sdk);
    // When the foreground command runs, fushid's restart kills the process tree (`#close(live, true)`):
    // the CLI's group and the groups its Bash commands made for themselves (a group kill alone left both
    // commands running, reparented to init: the probe this test began as).
    const kill = (async () => {
      await until(() => existsSync(fg) && existsSync(bg));
      if (child) await killTree(child);
    })();
    await realCli({
      sandbox,
      cwd: scratch,
      env,
      calls: [
        {
          tool: "Bash",
          input: { command: `echo $$ > ${bg}; exec sleep 300`, description: "bg", run_in_background: true },
        },
        { tool: "Bash", input: { command: `echo $$ > ${fg}; exec sleep 300`, description: "fg" } },
      ],
      extra: { spawnClaudeCodeProcess: spawner },
      partial: true,
    });
    await kill.catch((err) => {
      throw new Error(
        `${(err as Error).message}: bg ${existsSync(bg)}, fg ${existsSync(fg)}, child ${child?.pid}`,
      );
    });
    const pids = [bg, fg].map((f) => Number(readFileSync(f, "utf8").trim()));
    assert.ok(
      pids.every((p) => p > 1),
      pids.join(","),
    );
    await until(() => pids.every((p) => !alive(p)), 5_000).catch(() => {});
    assert.deepEqual(
      pids.map((p) => alive(p)),
      [false, false],
      "the background task and the foreground command died with the process group",
    );
  });
});

describe("a session's process tree: the tree walk", () => {
  it("lists every descendant and the groups they made, never the root's own group or fushid's", () => {
    // fushid 100 (group 100) started the CLI 200 (its own group 200); the CLI's Bash commands made groups of
    // their own (300, 400), one with a child (301); 500 is someone else's.
    const table = parseProcessTable(
      [
        "100 1 100",
        "200 100 200",
        "201 200 200",
        "300 200 300",
        "301 300 300",
        "400 200 400",
        "500 1 500",
        "x y z",
      ].join("\n"),
    );
    assert.equal(table.length, 7, "an unreadable line is left out");
    const d = descendants(200, table, 100);
    assert.deepEqual([...d.groups].sort(), [300, 400]);
    assert.deepEqual([...d.pids].sort(), [201, 300, 301, 400]);
    // A descendant in fushid's own group (it can't be) is never a group to kill.
    const odd = descendants(200, parseProcessTable("100 1 100\n200 100 200\n210 200 100"), 100);
    assert.deepEqual(odd.groups, []);
    // A loop in the table doesn't hang it.
    assert.deepEqual(descendants(1, parseProcessTable("2 3 2\n3 2 3"), 100).pids, []);
  });
});

/**
 * A real owner session (the session manager, the real CLI against the scripted API) that started a
 * background command and is running a foreground one, each writing its shell's pid; then `end` ends it.
 */
async function realSession(end: (h: ReturnType<typeof harness>, sid: string) => void): Promise<number[]> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fushi-stop-")));
  // Each command writes its shell's pid in the session's own `$TMPDIR` (a known-local write to its own
  // place: no card, and the session stays clean, so no restart at a mark). Filled once the session's ID is
  // known, before the CLI's first request.
  const calls: ScriptedCall[] = [];
  const api = await scriptedApi(calls);
  try {
    const h = harness({
      home: join(home, "home"),
      persona: { sessions: { env: { pass: ["ANTHROPIC_API_KEY"] } } },
      extra: {
        runtime: claudeRuntime(),
        baseEnv: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          HOME: join(home, "home"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
          ANTHROPIC_API_KEY: "test-key",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    });
    h.mgr.deliver("e1", dm("run them"));
    const sid = h.mgr.sessionOf("e1")?.sessionId as string;
    const tmp = bashTmpdir(h.paths, join(h.paths.sessionsDir, sid, "tmp"));
    const bg = join(tmp, "bg.pid");
    const fg = join(tmp, "fg.pid");
    // No `$$` (a variable marks the session): each runs a sleep of its own length, found by it.
    const n = 3000 + Math.floor(Math.random() * 900);
    calls.push(
      {
        tool: "Bash",
        input: { command: `touch ${bg}; sleep ${n}`, description: "bg", run_in_background: true },
      },
      { tool: "Bash", input: { command: `touch ${fg}; sleep ${n + 1}`, description: "fg" } },
    );
    await until(() => existsSync(fg) && existsSync(bg), 30_000).catch((err) => {
      throw new Error(
        `${(err as Error).message}: ${h.logs.slice(-5).join(" | ")} | approvals ${h.approvals.pending().length} | audit ${JSON.stringify(h.db.prepare("SELECT kind, decision, reason FROM audit ORDER BY audit_id DESC LIMIT 4").all())}`,
      );
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, false, "clean: no restart");
    const pidOf = async (secs: number) => {
      const r = await spawnProcess(["/usr/bin/pgrep", "-f", `^sleep ${secs}$`], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 5_000,
      });
      return Number(r.stdout.text.trim().split("\n")[0]);
    };
    const pids = [await pidOf(n), await pidOf(n + 1)];
    assert.ok(
      pids.every((p) => p > 1 && alive(p)),
      pids.join(","),
    );
    end(h, sid);
    await until(() => pids.every((p) => !alive(p)), 10_000).catch(() => {});
    return pids;
  } finally {
    api.server.close();
  }
}

describe("every way a session's process ends kills its commands too [mac]", () => {
  it("[mac] a session stop: its foreground command and its background task are gone", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const pids = await realSession((h, sid) => h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit)));
    assert.deepEqual(pids.map(alive), [false, false]);
  });

  it("[mac] the kill switch (`/fushi stop all`): its foreground command and its background task are gone", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const pids = await realSession((h) => {
      h.hub.transaction((emit) => h.mgr.interruptAll("console", emit));
    });
    assert.deepEqual(pids.map(alive), [false, false]);
  });
});

describe("a CLI the last fushid left: checked before anything under it is killed", () => {
  const at = "2026-11-20T09:00:00.000Z";
  const t = Date.parse(at);
  it("kills only the process that is still that CLI", () => {
    const cli = { startMs: t, pgid: 4242, command: "/x/claude-agent-sdk-darwin-arm64/claude" };
    assert.equal(notThatCli(4242, at, cli), undefined);
    assert.equal(notThatCli(4242, at, { ...cli, startMs: t + 900 }), undefined, "ps gives seconds");
    assert.match(notThatCli(4242, at, undefined) ?? "", /gone/);
    assert.match(notThatCli(4242, at, { ...cli, pgid: 1 }) ?? "", /doesn't lead its own process group/);
    assert.match(notThatCli(4242, at, { ...cli, startMs: t + 60_000 }) ?? "", /another process has the pid/);
    assert.match(notThatCli(4242, at, { ...cli, command: "/usr/sbin/sshd" }) ?? "", /isn't Claude Code/);
    assert.match(notThatCli(4242, undefined, cli) ?? "", /start isn't recorded/);
  });

  it("reads one process with ps", () => {
    const me = processInfo(process.pid);
    assert.ok(me && me.startMs <= Date.now() && /node/.test(me.command), JSON.stringify(me));
  });
});
