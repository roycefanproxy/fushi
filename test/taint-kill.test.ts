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
import { type StreamingChild, spawnProcess, spawnStreaming } from "../src/core/process/spawn.ts";
import {
  approvedLine,
  bootTimeMs,
  CRASH_WINDOW_MS,
  descendants,
  endStragglers,
  type GateProbe,
  type GateRow,
  gateLine,
  gateToken,
  groupAlive,
  killTree,
  type MemberRow,
  memberTable,
  newRunTag,
  notThatCli,
  parseEtime,
  parseGateTable,
  parseMemberTable,
  parseProcessTable,
  processInfo,
  RUN_VAR,
  RunProcesses,
  readTags,
  runScope,
  type SweepReads,
  sparingApproved,
  stragglers,
  sweep,
  TagScan,
} from "../src/core/process/tree.ts";
import { getSession, updateSession } from "../src/core/registry/index.ts";
import type { LeftoverGroup } from "../src/core/sessions/leftovers.ts";
import { claudeCodeSpawner } from "../src/runtimes/claude/env.ts";
import { sessionOptions } from "../src/runtimes/claude/options.ts";
import { waitUntil } from "./support/clock.ts";
import { LARK_NEVER } from "./support/modules.ts";
import { alive, realCli, realOwnerSession } from "./support/real-cli.ts";
import { auditCount } from "./support/registry.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { dm, type Harness, harness, started } from "./support/sessions-world.ts";

/**
 * How long a test waits on a real sweep. Its `ps -E` listings read every process's command line and
 * environment, so a busy machine makes them slow, long command lines most: on one Mac 0.15 s during a full
 * `pnpm test`, 4.3 s while the filler test below had its 75 up, 3 to 20 s beside more of them (past the 5 s
 * this wait had). A sweep gives each listing 15 s (tree.ts `TAG_READ_TIMEOUT_MS`) before it counts as
 * incomplete and tries again 2 s later: this outlasts both, so the wait fails only when the sweep does.
 */
const SWEEP_MS = 60_000;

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
      await waitUntil(() => existsSync(fg) && existsSync(bg), 20_000);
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
    await waitUntil(() => pids.every((p) => !alive(p)), 5_000).catch(() => {});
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
async function realSession(end: (h: Harness, sid: string) => void): Promise<boolean[]> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fushi-stop-")));
  // `run_in_background: true` marks a clean session; under the default `restrict` mode that triggers a
  // mid-turn restart, denying `fg` and killing `bg` before `end` runs. Use `keep`/`open` (as
  // `test/red-team.test.ts` does for the scripted API) so the mark doesn't restart mid-turn and both
  // commands stay up for `end` to kill. Each writes a marker in `$TMPDIR` and sleeps a unique length.
  const n = 3000 + Math.floor(Math.random() * 900);
  const w = await realOwnerSession({
    home: join(home, "home"),
    prompt: "run them",
    sessions: { ownerDm: { whenMarked: "keep", credentialsWhenMarked: "open" } },
    calls: (tmp) => [
      {
        tool: "Bash",
        input: {
          command: `touch ${join(tmp, "bg.pid")}; sleep ${n}`,
          description: "bg",
          run_in_background: true,
        },
      },
      { tool: "Bash", input: { command: `touch ${join(tmp, "fg.pid")}; sleep ${n + 1}`, description: "fg" } },
    ],
  });
  const { h, sid } = w;
  try {
    const bg = join(w.tmp, "bg.pid");
    const fg = join(w.tmp, "fg.pid");
    await waitUntil(() => existsSync(fg) && existsSync(bg), 30_000).catch((err) => {
      throw new Error(
        `${(err as Error).message}: ${h.logs.slice(-5).join(" | ")} | approvals ${h.approvals.pending().length} | audit ${JSON.stringify(h.db.prepare("SELECT kind, decision, reason FROM audit ORDER BY audit_id DESC LIMIT 4").all())}`,
      );
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true, "run_in_background marked the session");
    assert.equal(auditCount(h.db, "session.restart_tainted"), 0, "kept open: no mid-turn restart");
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
    await waitUntil(() => pids.every((p) => !alive(p)), 10_000).catch(() => {});
    // Sample before `finally` calls `shutdown()`, so the assertion tests `end`, not teardown.
    return pids.map(alive);
  } finally {
    // Whatever happened above (a failure, the test's timeout), the CLI and its commands end here: a CLI left
    // running keeps this file's process, and so the whole test run, waiting forever.
    await h.mgr.shutdown(new Date(Date.now() + 10_000)).catch(() => {});
    w.api.server.close();
  }
}

describe("every way a session's process ends kills its commands too [mac]", () => {
  it("[mac] a session stop: its foreground command and its background task are gone", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const after = await realSession((h, sid) =>
      h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit)),
    );
    assert.deepEqual(after, [false, false]);
  });

  it("[mac] the kill switch (`/fushi stop all`): its foreground command and its background task are gone", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const after = await realSession((h) => {
      h.hub.transaction((emit) => h.mgr.interruptAll("console", emit));
    });
    assert.deepEqual(after, [false, false]);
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

// ---- What a command left outside the tree (h1): the run's tag, its recorded groups, the sweep ----

const SCOPE = runScope("/home/o/.fushi", "fushi");
const TAG = `${SCOPE}.${"a".repeat(32)}`;
const OTHER_PERSONA = `${runScope("/home/o/.fushi", "work")}.${"b".repeat(32)}`;
const OTHER_HOME = `${runScope("/tmp/t/.fushi", "fushi")}.${"c".repeat(32)}`;

/** A `ps -o pid=,command=` line. */
const psLine = (pid: number, rest: string) => `${String(pid).padStart(6)} ${rest}`;

/** A detached child of this test: it leads its own group, so its pgid is its pid. */
const child = (argv: string[], set: Record<string, string> = {}) =>
  spawnStreaming(argv, { env: { kind: "allowlist" }, secrets: new Map(), set });

describe("a session's run: its tag", () => {
  it("a run's tag: the persona's scope (one per FUSHI home and persona) and 128 random bits", () => {
    assert.match(SCOPE, /^[0-9a-f]{16}$/);
    assert.equal(runScope("/home/o/.fushi/", "fushi"), SCOPE, "the same home, however it is spelled");
    assert.notEqual(runScope("/home/o/.fushi", "work"), SCOPE, "another persona");
    assert.notEqual(runScope("/tmp/t/.fushi", "fushi"), SCOPE, "another home");
    const a = newRunTag(SCOPE);
    assert.match(a, new RegExp(`^${SCOPE}\\.[0-9a-f]{32}$`));
    assert.notEqual(newRunTag(SCOPE), a);
    assert.throws(() => newRunTag("not a scope"), /not a run scope/);
  });

  it("reads `ps -E`'s environment part only, streamed: a command line's mention, or no whole word, is never a tag; any chunking reads the same", () => {
    const lines: Array<[number, string, string]> = [
      // A node loop the session started: its environment shows the tag.
      [101, "node -e setInterval(()=>{},1000)", ` PATH=/usr/bin ${RUN_VAR}=${TAG} HOME=/home/o`],
      // The owner's own grep for it: the tag is in its command line, its environment has none.
      [102, `grep ${RUN_VAR}=${TAG} /tmp/log`, " PATH=/usr/bin HOME=/home/o"],
      // A shell loop (a platform binary on macOS 26): `ps -E` shows no environment at all.
      [103, "sh -c while :; do sleep 1; done", ""],
      // An argument with a newline is one line (`ps` writes \012), never a row of its own.
      [104, `node x\\012  999 ${RUN_VAR}=${TAG}`, " HOME=/home/o"],
      // Only a whole `NAME=value` word counts.
      [105, "node y", ` X${RUN_VAR}=${TAG} ${RUN_VAR}=${TAG}x`],
      // Another persona's process: its tag reads, and the selection never takes it (below).
      [106, "node z", ` ${RUN_VAR}=${OTHER_PERSONA}`],
      // A command line of 2 MB: read in pieces, its tag found all the same.
      [108, `node ${"q".repeat(2_000_000)}`, ` ${RUN_VAR}=${TAG}`],
    ];
    const plain = `${lines.map(([pid, c]) => psLine(pid, c)).join("\n")}\n${psLine(107, "sh")}\n`;
    // 107 exec'd between the two listings: its command lines differ, so its environment can't be told apart.
    const withEnv = `${lines.map(([pid, c, env]) => psLine(pid, c + env)).join("\n")}\n${psLine(107, `node w ${RUN_VAR}=${TAG}`)}\n`;
    const read = (size: number) => {
      const scan = new TagScan();
      for (let i = 0; i < plain.length; i += size) scan.plain(plain.slice(i, i + size));
      for (let i = 0; i < withEnv.length; i += size) scan.withEnv(withEnv.slice(i, i + size));
      return Object.fromEntries([...scan.tags].sort(([a], [b]) => a - b));
    };
    const expected = { 101: [TAG], 106: [OTHER_PERSONA], 108: [TAG] };
    assert.deepEqual(read(1 << 20), expected);
    for (const size of [1, 7, 61, 4096]) assert.deepEqual(read(size), expected, `chunks of ${size}`);
  });

  it("[mac] the real `ps -E`: a node process's tag is found; a command line's, another persona's or another home's never match", {
    skip: process.platform !== "darwin" && "macOS's ps -E",
  }, async () => {
    const mine = newRunTag(runScope(tmpdir(), `sweep-${process.pid}`));
    const otherPersona = newRunTag(runScope(tmpdir(), `other-${process.pid}`));
    const otherHome = newRunTag(runScope(join(tmpdir(), "elsewhere"), `sweep-${process.pid}`));
    const loop = "setInterval(() => {}, 1000)";
    const kids = {
      tagged: child([process.execPath, "-e", loop], { [RUN_VAR]: mine }),
      platform: child(["/bin/sleep", "300"], { [RUN_VAR]: mine }),
      mentioned: child([process.execPath, "-e", loop, `${RUN_VAR}=${mine}`]),
      otherPersona: child([process.execPath, "-e", loop], { [RUN_VAR]: otherPersona }),
      otherHome: child([process.execPath, "-e", loop], { [RUN_VAR]: otherHome }),
    };
    try {
      await waitUntil(() => Object.values(kids).every((k) => k.pid !== undefined && alive(k.pid)), 5_000);
      await new Promise((r) => setTimeout(r, 300));
      const tags = (await readTags()) as Map<number, string[]>;
      assert.ok(tags, "the listing worked");
      const of = (k: StreamingChild) => tags.get(k.pid as number) ?? [];
      assert.deepEqual(of(kids.tagged), [mine]);
      assert.deepEqual(of(kids.mentioned), [], "a command line's mention is never a tag");
      assert.deepEqual(of(kids.otherPersona), [otherPersona]);
      assert.deepEqual(of(kids.otherHome), [otherHome]);
      // Whether `ps -E` shows a platform binary's environment depends on the macOS version: 26 hides it,
      // older ones show it. Hidden, its recorded group finds it; shown, its tag does, and it is ended too.
      const shown = of(kids.platform).length === 1;
      assert.deepEqual(of(kids.platform), shown ? [mine] : []);
      const r = await endStragglers({ tagged: (t) => t === mine }, undefined, 100).done;
      assert.equal(r.complete, true);
      assert.deepEqual(
        [...r.ended.pids].sort(),
        [kids.tagged.pid, ...(shown ? [kids.platform.pid] : [])].sort(),
      );
      await waitUntil(() => !alive(kids.tagged.pid as number), 5_000);
      if (shown) await waitUntil(() => !alive(kids.platform.pid as number), 5_000);
      else assert.ok(alive(kids.platform.pid as number), "no tag shown, no recorded group: left alone");
      for (const k of [kids.mentioned, kids.otherPersona, kids.otherHome]) assert.ok(alive(k.pid as number));
    } finally {
      for (const k of Object.values(kids)) k.kill("SIGKILL");
    }
  });
});

describe("a session's run: the sweep", () => {
  const now = 10_000_000_000;
  const row = (pid: number, pgid: number, startMs = now - 60_000, ppid = 1): MemberRow => ({
    pid,
    ppid,
    pgid,
    startMs,
  });

  it("reads the bounded table: pids, groups and ages only", () => {
    const rows = parseMemberTable(
      ["  100     1   100      01:00", "  200   100   200 1-00:00:05", "x"].join("\n"),
      now,
    );
    assert.deepEqual(rows, [
      { pid: 100, ppid: 1, pgid: 100, startMs: now - 60_000 },
      { pid: 200, ppid: 100, pgid: 200, startMs: now - 86_405_000 },
    ]);
    assert.equal(parseEtime("1-02:03:04"), ((26 * 60 + 3) * 60 + 4) * 1000);
    assert.equal(parseEtime("05:06"), 306_000);
    assert.equal(parseEtime("x"), undefined);
    // The real one works here, whatever the platform's `ps` (the gate's and the sweep's flags alike).
    const me = memberTable()?.find((r) => r.pid === process.pid);
    assert.ok(me && me.startMs <= Date.now(), JSON.stringify(me));
  });

  it("ends the run's tagged processes and their groups, and its recorded groups; never another persona's, fushid's, an approved shell's or a reused pid's", () => {
    const members = [
      row(100, 100), // fushid
      row(200, 200, now - 60_000, 100), // the run's CLI
      row(300, 300), // a node loop its command left
      row(301, 300), // its child, an env -i'd one: no tag, same group
      row(400, 400), // another persona's
      row(450, 450), // another FUSHI home's (a test's)
      row(500, 500), // the owner's own
      row(601, 600), // a recorded group whose leader (600) is gone: a platform binary the shell left
      row(700, 700, now + 30_000), // a recorded group whose leader's pid was reused since
      row(800, 100), // something tagged in fushid's own group: never
      row(901, 900), // an approved shell's group (decision 10)
      row(1001, 1000), // a leaderless relay: its record a day old, every member young, seen alive just now
      row(1101, 1100), // a leaderless group last seen alive two hours ago (fushid was down since)
    ];
    const tags = new Map<number, string[]>([
      [200, [TAG]],
      [300, [TAG]],
      [400, [OTHER_PERSONA]],
      [450, [OTHER_HOME]],
      [800, [TAG]],
      [901, [TAG]],
    ]);
    const day = now - 24 * 60 * 60_000;
    const groups = () => [
      { pgid: 600, at: now - 10_000 },
      { pgid: 700, at: now - 10_000 },
      { pgid: 900, at: now - 10_000 },
      { pgid: 950, at: now - 10_000 }, // empty now
      { pgid: 100, at: now }, // fushid's own: never
      { pgid: 1000, at: day, seen: now - 30_000 },
      { pgid: 1100, at: day, seen: now - 2 * 60 * 60_000 },
    ];
    const spec = { tagged: (t: string) => t === TAG, groups, spareGroups: () => [900] };
    const run = stragglers(members, tags, spec, 100);
    assert.deepEqual(run.pids.sort(), [200, 300]);
    // Within a live run a leaderless group is always ended, however old its record (a look drops one it sees
    // empty, so its pgid has been that group's all along): the relay, and the one last seen long ago.
    assert.deepEqual(
      run.groups.sort((a, b) => a - b),
      [200, 300, 600, 1000, 1100],
    );
    // The kill switch keeps the warm process: its CLI and the CLI's group.
    const ks = stragglers(members, tags, { ...spec, spare: { pid: 200, pgid: 200 } }, 100);
    assert.deepEqual(ks.pids, [300]);
    assert.deepEqual(
      ks.groups.sort((a, b) => a - b),
      [300, 600, 1000, 1100],
    );
    assert.deepEqual(run.ambiguous, [], "nothing is ambiguous within a live run");
    // fushid's start: anything with this persona's scope, never another persona's or another home's; a
    // leaderless group only if it was seen alive within the crash window before the start, else it is the
    // owner's to decide.
    const start = stragglers(
      members,
      tags,
      {
        tagged: (t) => t.startsWith(`${SCOPE}.`),
        groups,
        crashWindow: { ms: CRASH_WINDOW_MS, at: now },
      },
      100,
    );
    assert.deepEqual(
      start.pids.sort((a, b) => a - b),
      [200, 300, 901],
    );
    assert.ok(start.groups.includes(1000), "the relay, seen 30 s before the start");
    assert.ok(!start.groups.includes(1100), "not seen since before the crash window");
    assert.deepEqual(start.ambiguous, [1100], "neither ended nor forgotten: the owner's card");
  });

  it("fails closed: a tag listing that fails leaves the recorded groups ended and the sweep incomplete", async () => {
    const loop = child(["/bin/sh", "-c", "while :; do sleep 1; done"]);
    try {
      await waitUntil(() => loop.pid !== undefined && alive(loop.pid), 5_000);
      const pgid = loop.pid as number;
      const r = await endStragglers(
        { tagged: () => true, groups: () => [{ pgid, at: Date.now() }] },
        undefined,
        100,
        { members: memberTable, tags: async () => undefined },
      ).done;
      assert.equal(r.complete, false, "the caller keeps its records and tries again");
      assert.deepEqual(r.ended.groups, [pgid]);
      await waitUntil(() => !alive(pgid), 5_000);
      // And the bounded table failing too: nothing signalled, still incomplete, never "nothing left".
      const none = await endStragglers(
        { tagged: () => true, groups: () => [{ pgid: 4_000_000, at: 0 }] },
        undefined,
        100,
        {
          members: () => undefined,
          tags: async () => new Map(),
        },
      ).done;
      assert.deepEqual(none, { ended: { pids: [], groups: [] }, complete: false });
    } finally {
      loop.kill("SIGKILL");
    }
  });

  it("[mac] a machine full of long command lines (the filler attack): the recorded group and the tagged loop still die", {
    skip: process.platform !== "darwin" && "macOS's ps -E",
  }, async () => {
    // Each filler's arguments are ~1 MB (ARG_MAX): 75 of them (75 MB of listing) made the buffered `ps`
    // (64 MB) fail with ENOBUFS, and the sweep end nothing. Read as a stream, they cost time only.
    const tag = newRunTag(runScope(tmpdir(), `filler-${process.pid}`));
    const big = "a".repeat(1_000_000);
    const fillers = Array.from({ length: 75 }, () => child(["/bin/sh", "-c", "sleep 60; :", "x", big]));
    const recorded = child(["/bin/sh", "-c", "while :; do sleep 1; done"]);
    const tagged = child([process.execPath, "-e", "setInterval(() => {}, 1000)"], { [RUN_VAR]: tag });
    try {
      await waitUntil(
        () => [...fillers, recorded, tagged].every((k) => k.pid !== undefined && alive(k.pid)),
        10_000,
      );
      await new Promise((r) => setTimeout(r, 500));
      const r = await endStragglers(
        { tagged: (t) => t === tag, groups: () => [{ pgid: recorded.pid as number, at: Date.now() }] },
        undefined,
        100,
      ).done;
      assert.equal(r.complete, true);
      await waitUntil(() => !alive(recorded.pid as number) && !alive(tagged.pid as number), 5_000);
      assert.ok(
        fillers.every((f) => alive(f.pid as number)),
        "nothing else was touched",
      );
    } finally {
      for (const k of [...fillers, recorded, tagged]) k.kill("SIGKILL");
    }
  });

  it("a record from before this machine's last boot is no process's: the boot time reads", () => {
    const boot = bootTimeMs();
    assert.ok(
      boot !== undefined && boot < Date.now() && boot > Date.now() - 10 * 365 * 86_400_000,
      String(boot),
    );
  });
});

describe("a session's run: the gate records each command's group before it runs", () => {
  /** A probe over a table the test sets, with the shells' command lines. */
  function probe(rows: () => GateRow[], lines: Map<number, string>) {
    const looks: number[] = [];
    const resumed: number[] = [];
    const p: GateProbe = {
      resume: (pid) => resumed.push(pid),
      table: async () => {
        looks.push(performance.now());
        return rows();
      },
      commands: async (pids) =>
        new Map(pids.flatMap((pid) => (lines.has(pid) ? [[pid, lines.get(pid) as string]] : []))),
    };
    return { p, looks, resumed };
  }

  it("a stopped shell at its gate line: the groups under the CLI recorded, then every stopped leader under it resumed", async () => {
    const token = gateToken("toolu_1");
    const rows: GateRow[] = parseGateTable(
      [
        "100 1 100 Ss",
        "200 100 200 S",
        "300 200 300 Ts",
        "301 300 300 S",
        "400 200 400 S",
        "500 1 500 T",
      ].join("\n"),
    );
    const { p, resumed } = probe(() => rows, new Map([[300, `zsh -c eval '${gateLine(token)}ls'`]]));
    const seen: number[][] = [];
    const run = new RunProcesses(TAG, { probe: p, onGroups: (g) => seen.push(g.map((x) => x.pgid).sort()) });
    run.attach(200);
    assert.equal(run.gate("toolu_1"), gateLine(token));
    await waitUntil(() => seen.length > 0, 2_000);
    // Every group under the CLI but its own; never 500, a stopped process outside the tree, nor 301.
    assert.deepEqual(seen, [[300, 400]]);
    assert.deepEqual(resumed, [300]);
    assert.equal(run.waiting("toolu_1"), false, "its shell was seen");
    run.end();
  });

  it("looks on after a call ends (a background call ends before its shell stops), within deadlines, backing off", async () => {
    let clock = 1_000_000;
    const { p, looks } = probe(() => parseGateTable("200 100 200 S"), new Map());
    const run = new RunProcesses(TAG, { probe: p, now: () => clock });
    run.gate("toolu_2");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(looks.length, 0, "no CLI yet: nothing to look under");
    run.attach(200);
    await waitUntil(() => looks.length >= 4, 2_000);
    // The waits double from 10 ms: 20, 40, then 80 ms between looks. A busy machine runs a timer late, never
    // early, so each gap is at least its wait (comparing the last gap with the first, as this did, fails
    // when the first look runs late).
    const gaps = looks.slice(1, 4).map((t, i) => t - (looks[i] as number));
    assert.ok(
      gaps.every((g, i) => g >= 20 * 2 ** i - 1),
      `backs off: ${gaps}`,
    );
    run.done("toolu_2");
    assert.equal(run.waiting("toolu_2"), true, "still looked for after its call ended");
    clock += 31_000;
    await waitUntil(() => !run.waiting("toolu_2"), 2_000);
    const n = looks.length;
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(looks.length <= n + 1, "no more looks once it expired");
    // A call allowed and never run: dropped at its deadline.
    run.gate("toolu_3");
    clock += 16 * 60_000;
    await waitUntil(() => !run.waiting("toolu_3"), 2_000);
    run.end();
    assert.equal(run.gate("toolu_4"), gateLine(gateToken("toolu_4")), "a closing process's call still waits");
    assert.equal(run.waiting("toolu_4"), false);
  });

  it("drops a recorded group as soon as a look sees it gone", async () => {
    let rows = parseGateTable(["200 100 200 S", "300 200 300 Ts", "301 1 600 S"].join("\n"));
    const seen: number[][] = [];
    const { p } = probe(() => rows, new Map([[300, `x '${gateLine(gateToken("a"))}'`]]));
    const run = new RunProcesses(TAG, { probe: p, onGroups: (g) => seen.push(g.map((x) => x.pgid)) });
    run.attach(200);
    run.record([600]);
    run.gate("a");
    await waitUntil(() => run.groups.some((g) => g.pgid === 300), 2_000);
    rows = parseGateTable(["200 100 200 S", "300 200 300 S", "310 200 310 Ts"].join("\n"));
    run.gate("b");
    await waitUntil(() => !run.groups.some((g) => g.pgid === 600), 2_000);
    assert.deepEqual(run.groups.map((g) => g.pgid).sort(), [300, 310]);
    run.end();
  });

  it("records a close's listing too, once per group, never the CLI's own", () => {
    const seen: number[] = [];
    const run = new RunProcesses(TAG, { onGroups: (g) => seen.push(g.length) });
    run.attach(200);
    run.record([300, 400, 200, 1, 0], 5);
    run.record([300], 9);
    assert.deepEqual(run.groups, [
      { pgid: 300, at: 5, seen: 5 },
      { pgid: 400, at: 5, seen: 5 },
    ]);
    assert.deepEqual(seen, [2]);
  });

  it("the real gate (this platform's `ps`): a shell stopped at its gate line is recorded and resumed, also when its call ended first", async () => {
    // The CLI is this test process; the shell its detached child. On Linux this checks procps lists them.
    const run = new RunProcesses(TAG);
    run.attach(process.pid);
    const line = run.gate("toolu_bg").trimEnd();
    // Like a `run_in_background` call: its PostToolUse comes as it starts, before its shell stops.
    run.done("toolu_bg");
    const sh = child(["/bin/sh", "-c", `sleep 0.3; ${line}; exit 0`]);
    try {
      await waitUntil(() => sh.exitCode !== null, 10_000);
      assert.equal(sh.exitCode, 0, "resumed, it ran to the end");
      assert.ok(run.groups.some((g) => g.pgid === sh.pid));
      assert.equal(run.waiting("toolu_bg"), false);
    } finally {
      run.end();
      sh.kill("SIGKILL");
    }
  });
});

describe("owner decision 10: a command approved to outlive the session is left alone", () => {
  it("its line takes the tag out and stops its shell once; a fresh token per call", () => {
    const run = new RunProcesses(TAG);
    const line = run.approve("toolu_9");
    const token = /: fushi-approved ([0-9a-f]{32}); kill -STOP \$\$\n$/.exec(line)?.[1] as string;
    assert.equal(line, approvedLine(token));
    assert.match(line, new RegExp(`^unset ${RUN_VAR}; `));
    assert.notEqual(run.approve("toolu_10"), line);
    assert.equal(run.waiting("toolu_9"), true);
    run.end();
  });

  it("the approved shell is the CLI's own child, stopped at its line with no gate line; seen once, its group is never recorded; no text claims it", async () => {
    // 300: the approved shell. 400: a gated shell whose command embeds the approved line. 510: a stopped
    // grandchild with the approved line. Then 600: a second claim of the token, after the first was seen.
    let table = parseGateTable(
      [
        "200 100 200 S",
        "300 200 300 Ts",
        "301 300 300 S",
        "400 200 400 Ts",
        "500 200 500 S",
        "510 500 510 Ts",
      ].join("\n"),
    );
    const lines = new Map<number, string>();
    const resumed: number[] = [];
    const run = new RunProcesses(TAG, {
      probe: {
        table: async () => table,
        commands: async (pids) => new Map(pids.map((pid) => [pid, lines.get(pid) ?? "x"])),
        resume: (pid) => resumed.push(pid),
      },
    });
    const approved = run.approve("toolu_a");
    const gate = run.gate("toolu_g");
    lines.set(300, `zsh -c eval '${approved}nohup ./w &'`);
    lines.set(400, `zsh -c eval '${gate}echo "${approved}"'`);
    lines.set(510, `sh -c '${approved}'`);
    run.attach(200);
    await waitUntil(() => run.approvedGroups().length > 0, 2_000);
    assert.deepEqual(run.approvedGroups(), [300]);
    assert.deepEqual(run.groups.map((g) => g.pgid).sort(), [400, 500, 510]);
    assert.deepEqual(resumed.sort(), [300, 400, 510], "every stopped leader under the CLI resumed");
    table = parseGateTable(["200 100 200 S", "300 200 300 S", "600 200 600 Ts"].join("\n"));
    lines.set(600, `zsh -c eval '${approved}x'`);
    run.gate("toolu_h");
    await waitUntil(() => run.groups.some((g) => g.pgid === 600), 2_000);
    assert.deepEqual(run.approvedGroups(), [300], "the token was taken when the approved shell was seen");
    run.end();
  });

  it("a close's listing leaves an approved shell's group out, its members with it", async () => {
    const a = child(["/bin/sh", "-c", "sleep 300 & wait"]);
    const b = child(["/bin/sh", "-c", "sleep 300"]);
    try {
      await waitUntil(() => [a, b].every((k) => k.pid !== undefined && alive(k.pid)), 5_000);
      await new Promise((r) => setTimeout(r, 200));
      const ap = a.pid as number;
      const bp = b.pid as number;
      const found = { groups: [ap, bp], pids: [ap, bp] };
      assert.deepEqual(sparingApproved(found, [ap]), { groups: [bp], pids: [bp] });
      assert.deepEqual(sparingApproved(found, []), found, "no approved shell: nothing kept");
    } finally {
      a.kill("SIGKILL");
      b.kill("SIGKILL");
    }
  });
});

describe("fushid's start: what the last fushid's sessions left recorded", () => {
  /** A session row of a fake world, and what a crashed fushid left recorded on it. */
  async function leftover(groups: (now: number) => Array<{ pgid: number; at: number; seen?: number }>) {
    const h = harness();
    const { sid } = await started(h, "e1", dm("hi"));
    updateSession(h.db, sid, { cliGroups: groups(Date.now()) });
    return { h, sid };
  }

  it("fails closed: a sweep that can't list every process keeps the records, tells the owner once, and a later one clears them", async () => {
    const loop = child(["/bin/sh", "-c", "while :; do sleep 1; done"]);
    try {
      await waitUntil(() => loop.pid !== undefined && alive(loop.pid), 5_000);
      const pgid = loop.pid as number;
      const { h, sid } = await leftover((now) => [{ pgid, at: now }]);
      const lines: string[] = [];
      const failing = harness({
        db: h.db,
        home: h.home,
        realKills: true,
        extra: {
          sweepReads: { members: memberTable, tags: async () => undefined },
          ownerLine: (t) => lines.push(typeof t === "string" ? t : t.text),
        },
      });
      failing.mgr.reconcileAtStart();
      // The recorded group still dies (the bounded table worked); the tags didn't read, so it isn't done.
      await waitUntil(() => !alive(pgid), 5_000);
      await waitUntil(() => lines.length > 0, 5_000);
      assert.match(lines[0] as string, /couldn't list this Mac's processes/);
      assert.deepEqual(
        getSession(h.db, sid)?.cliGroups.map((g) => g.pgid),
        [pgid],
        "kept for the next try",
      );
      // Its retry, 2 s later, can't list either: the owner isn't told again, and the record stays.
      await waitUntil(() => failing.logs.some((l) => /again in 10 s$/.test(l)), SWEEP_MS);
      assert.equal(lines.length, 1, "told once");
      assert.deepEqual(
        getSession(h.db, sid)?.cliGroups.map((g) => g.pgid),
        [pgid],
        "still kept",
      );
      // A working sweep's listings are real ones: on a busy machine they take seconds (SWEEP_MS).
      const working = harness({ db: h.db, home: h.home, realKills: true });
      working.mgr.reconcileAtStart();
      await waitUntil(() => getSession(h.db, sid)?.cliGroups.length === 0, SWEEP_MS);
    } finally {
      loop.kill("SIGKILL");
    }
  });

  it("a leaderless group unwatched too long goes to the owner's card: not ended, its record kept with when the owner was asked, across a restart, until the card decides", async () => {
    // A pgid no process has: nothing here may signal it, and a bug that did would reach nobody.
    const pgid = 90_000_000;
    const H = 60 * 60_000;
    // Recorded and last seen just now (after this machine's boot, which a CI runner's may be minutes ago);
    // fushid starts, by its own clock, two hours later.
    const t0 = Date.now();
    const { h, sid } = await leftover(() => [{ pgid, at: t0 - 1_000, seen: t0 }]);
    const reads: SweepReads = {
      members: () => [{ pid: pgid + 1, ppid: 1, pgid, startMs: t0 - 1_000 }],
      tags: async () => new Map(),
    };
    const start = (offers: LeftoverGroup[][], after = 2 * H) => {
      const next = harness({
        db: h.db,
        home: h.home,
        realKills: true,
        extra: {
          sweepReads: reads,
          processClock: () => t0 + after,
          leftovers: { offer: (g) => offers.push([...g]) },
        },
      });
      next.mgr.reconcileAtStart();
      return next;
    };
    const first: LeftoverGroup[][] = [];
    const a = start(first);
    await waitUntil(() => first.length === 1, 5_000);
    assert.deepEqual(
      first[0]?.map((g) => [g.pgid, g.sessionIds, g.seen]),
      [[pgid, [sid], t0]],
    );
    const asked = first[0]?.[0]?.asked as number;
    assert.equal(asked, t0 + 2 * H, "asked at this start");
    assert.ok(!a.logs.some((l) => /^ended what the last fushid/.test(l)), a.logs.join("\n"));
    await waitUntil(() => getSession(h.db, sid)?.cliGroups[0]?.asked === asked, 5_000);
    // fushid restarts before the owner answers (later still): the card again, its 24 h still counted from
    // the first ask.
    const second: LeftoverGroup[][] = [];
    const b = start(second, 3 * H);
    await waitUntil(() => second.length === 1, 5_000);
    assert.equal(second[0]?.[0]?.asked, asked);
    // The card is done with it (End, Leave them, or 24 h): its record goes.
    b.mgr.leftoverDecided(pgid);
    assert.deepEqual(getSession(h.db, sid)?.cliGroups, []);
  });

  it("a record from before this machine's last boot is dropped, never swept", async () => {
    const other = child(["/bin/sh", "-c", "while :; do sleep 1; done"]);
    try {
      await waitUntil(() => other.pid !== undefined && alive(other.pid), 5_000);
      const boot = bootTimeMs() as number;
      const { h, sid } = await leftover(() => [{ pgid: other.pid as number, at: boot - 1_000 }]);
      const next = harness({ db: h.db, home: h.home, realKills: true });
      next.mgr.reconcileAtStart();
      assert.deepEqual(getSession(h.db, sid)?.cliGroups, []);
      await new Promise((r) => setTimeout(r, 800));
      assert.ok(alive(other.pid as number), "someone else's group, with that pgid now");
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("a relay, and when a recorded group was last seen alive", () => {
  const H2 = 2 * 60 * 60_000;
  /** Each generation starts the next in the same group, then exits: every member is young, its leader gone. */
  const relay = () => child(["/bin/sh", "-c", "r() { ( sleep 0.5; r ) & }; r; sleep 0.3"]);

  it("within a live run a relay whose record is two hours old dies: a leaderless group is never skipped there", async () => {
    const r = relay();
    const pgid = r.pid as number;
    try {
      await waitUntil(() => r.exitCode !== null, 5_000);
      await new Promise((ok) => setTimeout(ok, 800));
      assert.ok(groupAlive(pgid), "the relay runs on, its leader gone");
      // Grab one ps snapshot that caught the relay (ps is non-atomic and can miss a handoff).
      let snap: MemberRow[] = [];
      await waitUntil(
        () => {
          snap = memberTable() ?? [];
          return snap.some((row) => row.pgid === pgid);
        },
        5_000,
        50,
      );
      const now = Date.now();
      // At start, seen two hours ago: skipped (it may have emptied while fushid was down).
      const stale = stragglers(snap, new Map(), {
        tagged: () => false,
        groups: () => [{ pgid, at: now - H2, seen: now - H2 }],
        crashWindow: { ms: CRASH_WINDOW_MS, at: now },
      });
      assert.deepEqual(stale.groups, []);
      assert.deepEqual(stale.ambiguous, [pgid], "the owner's to decide");
      // At start, seen just before the crash: ended.
      const fresh = stragglers(snap, new Map(), {
        tagged: () => false,
        groups: () => [{ pgid, at: now - H2, seen: now - 10_000 }],
        crashWindow: { ms: CRASH_WINDOW_MS, at: now },
      });
      assert.deepEqual(fresh.groups, [pgid]);
      const done = await endStragglers(
        { tagged: () => false, groups: () => [{ pgid, at: now - H2 }] },
        undefined,
        200,
      ).done;
      assert.deepEqual(done.ended.groups, [pgid]);
      await waitUntil(() => !groupAlive(pgid), 5_000, 50);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });

  it("fushid's start: a first sweep that can't list, then a retry ten minutes later, still ends a relay seen alive just before the start", async () => {
    const r = relay();
    const pgid = r.pid as number;
    try {
      await waitUntil(() => r.exitCode !== null, 5_000);
      await new Promise((ok) => setTimeout(ok, 800));
      assert.ok(groupAlive(pgid), "the relay runs on, its leader gone");
      const t0 = Date.now();
      const h = harness();
      const { sid } = await started(h, "e1", dm("hi"));
      updateSession(h.db, sid, { cliGroups: [{ pgid, at: t0 - H2, seen: t0 - 10_000 }] });
      let lists = 0;
      const offers: unknown[] = [];
      const next = harness({
        db: h.db,
        home: h.home,
        realKills: true,
        extra: {
          // The first listing fails. The retry comes 2 s later on the wall clock, but by fushid's clock ten
          // minutes after its start: the crash window judged then would leave the relay running.
          sweepReads: {
            members: () => (lists++ === 0 ? undefined : memberTable()),
            tags: async () => new Map(),
          },
          processClock: () => (lists === 0 ? t0 : t0 + 10 * 60_000),
          leftovers: { offer: (g) => offers.push(g) },
        },
      });
      next.mgr.reconcileAtStart();
      // Check kernel pgrp membership atomically: a non-atomic `ps` poll can miss a live relay mid-handoff
      // before the 2 s retry fires.
      await waitUntil(() => !groupAlive(pgid), 10_000, 50);
      assert.ok(lists >= 2, "ended by the retry");
      assert.deepEqual(offers, [], "judged at the start: ended, never the owner's to decide");
      await waitUntil(() => getSession(h.db, sid)?.cliGroups.length === 0, 5_000);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });

  it("endStragglers: a ps listing that misses a live relay mid-handoff re-reads and still ends it", async () => {
    assert.equal(groupAlive(0), false);
    assert.equal(groupAlive(1), false);
    assert.equal(groupAlive(-5), false);
    const r = relay();
    const pgid = r.pid as number;
    try {
      await waitUntil(() => r.exitCode !== null, 5_000);
      await new Promise((ok) => setTimeout(ok, 800));
      assert.ok(groupAlive(pgid), "the relay runs on, its leader gone");
      let calls = 0;
      const done = await endStragglers(
        { tagged: () => false, groups: () => [{ pgid, at: Date.now() - H2 }] },
        undefined,
        200,
        {
          // Call 1 simulates a non-atomic `ps` walking past the relay mid-handoff (exit 0, no rows for pgid).
          members: () => (calls++ === 0 ? [] : memberTable()),
          tags: async () => new Map(),
        },
      ).done;
      assert.equal(done.complete, true);
      assert.deepEqual(done.ended.groups, [pgid], "re-read caught and ended the missed relay");
      assert.ok(calls >= 2, `re-read ps after seeing pgid alive (calls=${calls})`);
      await waitUntil(() => !groupAlive(pgid), 5_000, 50);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });

  it("fushid's start: when ps keeps missing a live relay, the sweep fails closed, keeps its record, and the retry ends it", async () => {
    const r = relay();
    const pgid = r.pid as number;
    try {
      await waitUntil(() => r.exitCode !== null, 5_000);
      await new Promise((ok) => setTimeout(ok, 800));
      assert.ok(groupAlive(pgid), "the relay runs on, its leader gone");
      const t0 = Date.now();
      const h = harness();
      const { sid } = await started(h, "e1", dm("hi"));
      updateSession(h.db, sid, { cliGroups: [{ pgid, at: t0 - H2, seen: t0 - 10_000 }] });
      let lists = 0;
      const offers: unknown[] = [];
      const next = harness({
        db: h.db,
        home: h.home,
        realKills: true,
        extra: {
          // Attempt 0's read and both immediate re-reads return `[]` (exit 0, missing the live relay).
          // The 2 s retry sees it, with fushid's clock ten minutes after start.
          sweepReads: {
            members: () => (lists++ < 3 ? [] : memberTable()),
            tags: async () => new Map(),
          },
          processClock: () => (lists === 0 ? t0 : t0 + 10 * 60_000),
          leftovers: { offer: (g) => offers.push(g) },
        },
      });
      next.mgr.reconcileAtStart();
      // Attempt 0 read ps 3 times (initial + 2 re-reads), saw pgid still alive, failed closed, and kept the record.
      await new Promise((ok) => setTimeout(ok, 200));
      assert.equal(lists, 3);
      assert.ok(groupAlive(pgid), "relay still alive before retry");
      assert.deepEqual(
        getSession(h.db, sid)?.cliGroups.map((g) => g.pgid),
        [pgid],
        "record kept while ps keeps missing the live relay",
      );
      await waitUntil(() => !groupAlive(pgid), 10_000, 50);
      assert.ok(lists >= 4, "ended by the retry");
      assert.deepEqual(offers, [], "judged at the start: ended, never the owner's to decide");
      await waitUntil(() => getSession(h.db, sid)?.cliGroups.length === 0, 5_000);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });

  it("the recorded groups get SIGKILL at the grace, whatever the tag listing takes", async () => {
    const stubborn = child(["/bin/sh", "-c", "trap '' TERM; while :; do sleep 1; done"]);
    const pgid = stubborn.pid as number;
    try {
      await waitUntil(() => alive(pgid), 5_000);
      await new Promise((ok) => setTimeout(ok, 200));
      const t0 = Date.now();
      let tagsDone = false;
      const swept = endStragglers(
        { tagged: () => true, groups: () => [{ pgid, at: Date.now() }] },
        undefined,
        200,
        {
          members: memberTable,
          tags: async () => {
            await new Promise((ok) => setTimeout(ok, 3_000));
            tagsDone = true;
            return new Map();
          },
        },
      );
      await waitUntil(() => !groupAlive(pgid), 5_000, 50);
      assert.ok(
        Date.now() - t0 < 2_000 && !tagsDone,
        `killed after ${Date.now() - t0} ms, before the tags came`,
      );
      assert.equal((await swept.done).complete, true);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });

  it("the watch: groups seen alive are kept with when, those seen gone are dropped, an approved shell's too, and the row hears every change", async () => {
    let clock = 1_000_000;
    let rows = parseGateTable(["200 100 200 S", "301 1 300 S", "401 1 400 S"].join("\n"));
    const kept: Array<Array<{ pgid: number; seen?: number | undefined }>> = [];
    const lines = new Map<number, string>();
    const run = new RunProcesses(TAG, {
      now: () => clock,
      watchMs: 20,
      onGroups: (g) => kept.push(g.map(({ pgid, seen }) => ({ pgid, seen }))),
      probe: {
        table: async () => rows,
        commands: async (pids) => new Map(pids.map((pid) => [pid, lines.get(pid) ?? "x"])),
        resume: () => {},
      },
    });
    run.attach(200);
    run.record([300, 400]);
    clock += 31_000;
    await waitUntil(() => kept.some((g) => g.some((x) => x.seen === clock)), 2_000);
    // 400 is gone: dropped, and the row told.
    rows = parseGateTable(["200 100 200 S", "301 1 300 S"].join("\n"));
    await waitUntil(() => run.groups.length === 1, 2_000);
    assert.deepEqual(
      kept.at(-1)?.map((g) => g.pgid),
      [300],
    );
    // An approved shell (the CLI's child at its line) whose group was recorded first: off the row at once.
    const line = run.approve("toolu_a");
    rows = parseGateTable(["200 100 200 S", "301 1 300 S", "500 200 500 Ts"].join("\n"));
    run.record([500]);
    lines.set(500, `zsh -c eval '${line}nohup ./w &'`);
    await waitUntil(() => run.approvedGroups().includes(500), 2_000);
    assert.ok(!run.groups.some((g) => g.pgid === 500));
    assert.ok(!(kept.at(-1) ?? []).some((g) => g.pgid === 500), "the row no longer has it");
    // The approved shell's group emptied: dropped too, so a later shell with that pid is never spared.
    rows = parseGateTable(["200 100 200 S", "301 1 300 S"].join("\n"));
    await waitUntil(() => run.approvedGroups().length === 0, 2_000);
    // A reused pgid: 300 seen empty, dropped; the pgid back as someone else's group is never the run's.
    rows = parseGateTable(["200 100 200 S"].join("\n"));
    await waitUntil(() => run.groups.length === 0, 2_000);
    rows = parseGateTable(["200 100 200 S", "300 1 300 S", "301 300 300 S"].join("\n"));
    await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(run.groups, []);
    const back = parseMemberTable(
      ["  300     1   300      00:05", "  301   300   300      00:05"].join("\n"),
    );
    assert.deepEqual(
      stragglers(back, new Map(), { tagged: () => false, groups: () => run.groups }).groups,
      [],
    );
    run.end();
  });

  it("the watch: a ps listing that misses a live group mid-handoff never drops its record or approved exemption", async () => {
    let clock = 1_000_000;
    let rows = parseGateTable(["200 100 200 S", "301 1 300 S"].join("\n"));
    const kernelAlive = new Set<number>([300, 500]);
    const kept: Array<Array<{ pgid: number; seen?: number | undefined }>> = [];
    const lines = new Map<number, string>();
    const run = new RunProcesses(TAG, {
      now: () => clock,
      watchMs: 20,
      onGroups: (g) => kept.push(g.map(({ pgid, seen }) => ({ pgid, seen }))),
      probe: {
        table: async () => rows,
        commands: async (pids) => new Map(pids.map((pid) => [pid, lines.get(pid) ?? "x"])),
        resume: () => {},
        groupAlive: (g) => kernelAlive.has(g),
      },
    });
    try {
      run.attach(200);
      run.record([300]);
      // Also register an approved group 500.
      const line = run.approve("toolu_handoff");
      rows = parseGateTable(["200 100 200 S", "301 1 300 S", "500 200 500 Ts"].join("\n"));
      lines.set(500, `zsh -c eval '${line}nohup ./w &'`);
      await waitUntil(() => run.approvedGroups().includes(500), 2_000);

      // `ps` misses both 300 and 500 mid-handoff, while the kernel still holds both groups.
      rows = parseGateTable(["200 100 200 S"].join("\n"));
      clock += 31_000;
      await waitUntil(() => kept.some((g) => g.some((x) => x.pgid === 300 && x.seen === clock)), 2_000);
      assert.deepEqual(
        run.groups.map((g) => g.pgid),
        [300],
        "recorded group kept when groupAlive confirms it still lives",
      );
      assert.deepEqual(
        run.approvedGroups(),
        [500],
        "approved group kept when groupAlive confirms it still lives",
      );

      // Once the kernel agrees both groups emptied, the watch drops both.
      kernelAlive.clear();
      await waitUntil(() => run.groups.length === 0 && run.approvedGroups().length === 0, 2_000);
    } finally {
      run.end();
    }
  });

  it("a sweep's closes share one tag listing for their SIGTERM pass and one for their SIGKILL pass", async () => {
    const kids = [0, 1, 2].map(() => child(["/bin/sh", "-c", "while :; do sleep 1; done"]));
    try {
      await waitUntil(() => kids.every((k) => k.pid !== undefined && alive(k.pid)), 5_000);
      await new Promise((ok) => setTimeout(ok, 200));
      const count = { tags: 0, members: 0 };
      const reads: SweepReads = {
        members: () => {
          count.members++;
          return memberTable();
        },
        tags: async () => {
          count.tags++;
          return new Map(kids.map((k, i) => [k.pid as number, [`tag-${i}`]]));
        },
      };
      const swept = sweep(() =>
        kids.map((_, i) => endStragglers({ tagged: (t) => t === `tag-${i}` }, undefined, 100, reads)),
      );
      for (const s of swept) {
        const r = await s.done;
        assert.equal(r.complete, true);
        assert.equal(r.ended.pids.length, 1, "each close's own tagged process");
      }
      await waitUntil(() => kids.every((k) => !alive(k.pid as number)), 5_000);
      assert.deepEqual(count, { tags: 2, members: 3 }, "per pass, not per close: three closes, one of each");
      // Outside a sweep, a close reads its own.
      const alone = endStragglers({ tagged: () => false }, undefined, 100, reads);
      await alone.done;
      assert.deepEqual(count, { tags: 3, members: 5 });
    } finally {
      for (const k of kids) k.kill("SIGKILL");
    }
  });

  it("a sweep shares one listing of each kind for every session it closes", async () => {
    const swept = sweep(() =>
      [1, 2, 3].map(() => endStragglers({ tagged: () => false, groups: () => [] }, undefined, 10)),
    );
    for (const s of swept) assert.equal((await s.done).complete, true);
  });
});
