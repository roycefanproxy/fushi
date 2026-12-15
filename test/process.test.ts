import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { BASIC_ENV, buildEnv, spawnProcess, spawnStreaming } from "../src/core/process/spawn.ts";
import { LARK_NEVER } from "./support/modules.ts";

const NODE = process.execPath;
const PRINT_ENV = "process.stdout.write(JSON.stringify(process.env))";
const secrets = new Map([
  ["LARK_APP_SECRET", "s3cret-value-123"],
  ["OTHER_TOKEN", "tok-456"],
]);
const base = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: "/home/owner",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  TZ: "UTC",
  USER: "owner",
  TMPDIR: tmpdir(),
  LARK_APP_SECRET: "s3cret-value-123",
  FUSHI_SECRET_X: "x",
  COPY_OF_TOKEN: "prefix-tok-456",
  COPY: "tok-456",
  NOT_ALLOWED: "nope",
  WANTED: "yes",
};

async function childEnvOf(env: Parameters<typeof spawnProcess>[1]["env"]): Promise<Record<string, string>> {
  const run = await spawnProcess([NODE, "-e", PRINT_ENV], { env, secrets, baseEnv: base, timeoutMs: 10_000 });
  assert.equal(run.exitCode, 0, run.stderr.text);
  return JSON.parse(run.stdout.text) as Record<string, string>;
}

const assertNoSecrets = (env: Record<string, string>) => {
  const text = JSON.stringify(env);
  for (const [name, value] of secrets) {
    assert.ok(!text.includes(name), `${name} reached the child`);
    assert.ok(!text.includes(value), `the value of ${name} reached the child`);
  }
  assert.ok(!("FUSHI_SECRET_X" in env));
};

describe("spawn helper: environment", () => {
  it("allowlist passes only the basics", async () => {
    const env = await childEnvOf({ kind: "allowlist" });
    assert.equal(env.NOT_ALLOWED, undefined);
    assert.equal(env.WANTED, undefined);
    assert.equal(env.HOME, "/home/owner");
    assert.equal(env.LC_ALL, "en_US.UTF-8");
    for (const k of Object.keys(env)) {
      assert.ok(BASIC_ENV.includes(k) || k.startsWith("LC_") || k === "__CF_USER_TEXT_ENCODING", k);
    }
    assertNoSecrets(env);
  });

  it("allowlist passes a named extra variable, and never a secret even when named", async () => {
    const env = await childEnvOf({
      kind: "allowlist",
      extra: ["WANTED", "LARK_APP_SECRET", "COPY_OF_TOKEN", "FUSHI_SECRET_X"],
    });
    assert.equal(env.WANTED, "yes");
    assert.equal(env.NOT_ALLOWED, undefined);
    assertNoSecrets(env);
  });

  it("ownerMinusSecrets passes the parent environment minus the blocklist", async () => {
    const env = await childEnvOf({ kind: "ownerMinusSecrets", never: LARK_NEVER });
    assert.equal(env.NOT_ALLOWED, "nope");
    assert.equal(env.WANTED, "yes");
    assertNoSecrets(env);
  });

  it("refuses an invalid extra name", () => {
    assert.throws(() => buildEnv({ kind: "allowlist", extra: ["A=B"] }, secrets, base), /invalid/);
  });
});

describe("spawn helper: running", () => {
  it("passes argv without a shell, with cwd and stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fushi-spawn-"));
    const run = await spawnProcess(
      [
        NODE,
        "-e",
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(process.argv[1]+'|'+process.cwd()+'|'+s))",
        "$(echo hi); rm -rf ~",
      ],
      { env: { kind: "allowlist" }, secrets, cwd: dir, timeoutMs: 10_000, input: "in" },
    );
    assert.equal(run.exitCode, 0, run.stderr.text);
    const [arg, cwd, input] = run.stdout.text.split("|");
    assert.equal(arg, "$(echo hi); rm -rf ~");
    assert.equal(realpathSync(cwd ?? ""), realpathSync(dir));
    assert.equal(input, "in");
  });

  it("reports the exit code and stderr", async () => {
    const run = await spawnProcess([NODE, "-e", "process.stderr.write('bad');process.exit(3)"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
    });
    assert.equal(run.exitCode, 3);
    assert.equal(run.stderr.text, "bad");
    assert.equal(run.timedOut, false);
  });

  it("tells onStderr each stderr chunk as it comes, past the cap too (repo-clones G6)", async () => {
    const seen: string[] = [];
    const r = await spawnProcess(
      [NODE, "-e", "for (let i = 0; i < 3; i++) process.stderr.write('progress ' + i * 50 + '%\\r')"],
      {
        env: { kind: "allowlist" },
        secrets,
        baseEnv: base,
        timeoutMs: 10_000,
        stderrCapture: { bytes: 4 },
        onStderr: (t) => {
          seen.push(t);
          throw new Error("ignored");
        },
      },
    );
    assert.equal(r.exitCode, 0);
    assert.equal(seen.join(""), "progress 0%\rprogress 50%\rprogress 100%\r");
    assert.equal(r.stderr.truncated, true);
  });

  it("reports a program that can't start", async () => {
    const run = await spawnProcess(["fushi-no-such-program"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
    });
    assert.equal(run.exitCode, null);
    assert.match(run.error ?? "", /ENOENT/);
  });

  it("kills a timed-out child, escalating to SIGKILL, and says so", async () => {
    const started = Date.now();
    // A child that ignores SIGTERM: `trap '' TERM` carries over `exec`. The timer starts at spawn, so the
    // timeout leaves the shell time to reach its trap even on a loaded machine (300 ms didn't: under
    // parallel suites the child got SIGTERM before the trap); this test is about the escalation, not speed.
    const run = await spawnProcess(["/bin/sh", "-c", "trap '' TERM; echo started; exec sleep 30"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 2000,
      killGraceMs: 200,
    });
    assert.equal(run.timedOut, true);
    assert.equal(run.exitCode, null);
    // The escalation is only observable once the child ignores SIGTERM, which it says by printing
    // `started`; on a machine too loaded to reach that line in time, SIGTERM alone ended it, as it should.
    if (run.stdout.text === "started\n") assert.equal(run.signal, "SIGKILL");
    else assert.equal(run.signal, "SIGTERM");
    assert.ok(Date.now() - started < 8000);
  });

  it("kills the whole process group, so a grandchild doesn't keep it alive", async () => {
    const grandchild = `require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});setInterval(()=>{},1000)`;
    const started = Date.now();
    const run = await spawnProcess([NODE, "-e", grandchild], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 300,
      killGraceMs: 3000,
    });
    assert.equal(run.timedOut, true);
    assert.equal(run.signal, "SIGTERM");
    // Killing only the child would leave the grandchild holding the pipes until SIGKILL and beyond.
    assert.ok(Date.now() - started < 2500);
  });

  it("a memory cap kills the group once its resident memory passes it, summed over the group; under it, nothing", async () => {
    // A grandchild holds the memory, so only a sum over the process group sees it.
    const hog = `require('node:child_process').spawn(process.execPath,['-e','const b=Buffer.alloc(300*2**20,1);setInterval(()=>b[0]++,50)'],{stdio:'inherit'});setInterval(()=>{},1000)`;
    const started = Date.now();
    const run = await spawnProcess([NODE, "-e", hog], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 20_000,
      maxRssBytes: 200 * 2 ** 20,
      rssPollMs: 50,
    });
    assert.equal(run.memoryExceeded, true);
    assert.equal(run.timedOut, false);
    assert.ok(Date.now() - started < 15_000);
    const small = await spawnProcess([NODE, "-e", "setTimeout(()=>{},300)"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
      maxRssBytes: 1024 * 2 ** 20,
      rssPollMs: 50,
    });
    assert.equal(small.exitCode, 0);
    assert.equal(small.memoryExceeded, undefined);
  });

  it("an abort kills the child", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const run = await spawnProcess([NODE, "-e", "setInterval(()=>{},1000)"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    assert.equal(run.aborted, true);
    assert.equal(run.timedOut, false);
    assert.equal(run.exitCode, null);
  });

  it("caps output by lines and by bytes, counts the rest and notes it", async () => {
    const print = "for(let i=1;i<=1000;i++)process.stdout.write('line '+i+'\\n')";
    const byLines = await spawnProcess([NODE, "-e", print], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
      capture: { bytes: 1_000_000, lines: 10 },
    });
    assert.equal(byLines.stdout.truncated, true);
    assert.equal(byLines.stdout.lines, 10);
    assert.equal(byLines.stdout.totalLines, 1000);
    assert.equal(byLines.stdout.text.split("\n")[9], "line 10");
    assert.match(byLines.stdout.note ?? "", /output truncated: kept 10 of 1000 lines/);

    const byBytes = await spawnProcess([NODE, "-e", print], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
      capture: { bytes: 25 },
    });
    assert.equal(byBytes.stdout.truncated, true);
    assert.equal(byBytes.stdout.text, "line 1\nline 2\nline 3\n"); // the partial fourth line is dropped
    assert.equal(byBytes.stdout.totalLines, 1000);

    const whole = await spawnProcess([NODE, "-e", "process.stdout.write('a\\nb')"], {
      env: { kind: "allowlist" },
      secrets,
      timeoutMs: 10_000,
      capture: { bytes: 100, lines: 2 },
    });
    assert.equal(whole.stdout.truncated, false);
    assert.equal(whole.stdout.text, "a\nb");
    assert.equal(whole.stdout.totalLines, 2);
    assert.equal(whole.stdout.note, undefined);
  });
});

describe("child_process ban", () => {
  const repo = resolve(dirname(new URL(import.meta.url).pathname), "..");
  const cp = ["child", "process"].join("_");

  it("biome rejects child_process outside src/core/process/ and allows it inside", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fushi-ban-"));
    copyFileSync(join(repo, "biome.json"), join(dir, "biome.json"));
    const files: Record<string, string> = {
      "src/a.ts": `import { exec } from "node:${cp}";\n\nexport const x = exec;\n`,
      "src/b.ts": `export const x = await import("${cp}");\n`,
      "test/c.test.ts": `export { spawn } from "node:${cp}";\n`,
      "tools/d.ts": `import { execFileSync } from "node:${cp}";\n\nexport const x = execFileSync;\n`,
      "src/core/process/ok.ts": `import { exec } from "node:${cp}";\n\nexport const x = exec;\n`,
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const run = await spawnProcess(
      [NODE, join(repo, "node_modules/@biomejs/biome/bin/biome"), "lint", "--reporter=json", "."],
      { env: { kind: "allowlist" }, secrets: new Map(), cwd: dir, timeoutMs: 60_000 },
    );
    const json = run.stdout.text.split("\n").find((l) => l.startsWith("{"));
    assert.ok(json, `no JSON report: ${run.stdout.text} ${run.stderr.text}`);
    const report = JSON.parse(json) as {
      diagnostics: Array<{ category: string; location: { path: string } }>;
    };
    const flagged = new Set(
      report.diagnostics
        .filter((d) => d.category === "lint/style/noRestrictedImports")
        .map((d) => d.location.path),
    );
    assert.deepEqual([...flagged].sort(), ["src/a.ts", "src/b.ts", "test/c.test.ts", "tools/d.ts"]);
    assert.notEqual(run.exitCode, 0);
  });
});

describe("spawnStreaming: exit listeners (live: MaxListenersExceededWarning, 11 exit listeners)", () => {
  it("any number of exit and error listeners stay off the child: no warning, each runs as on/once/off say", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
    process.on("warning", onWarning);
    try {
      const abort = new AbortController();
      // A child that lingers, as a closed Claude Code process does while its background work winds down.
      const child = spawnStreaming([NODE, "-e", "setInterval(() => {}, 1000)"], {
        env: { kind: "allowlist" },
        secrets,
        baseEnv: base,
        signal: abort.signal,
        killGraceMs: 200,
      });
      const fired: string[] = [];
      // What the Agent SDK does per waitForExit() and close(): many exit listeners, some removed again.
      for (let i = 0; i < 30; i++) {
        child.once("exit", () => fired.push(`once${i}`));
        child.once("error", () => {});
      }
      const removed = () => fired.push("removed");
      child.once("exit", removed);
      child.off("exit", removed);
      let onCalls = 0;
      child.on("exit", () => onCalls++);
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((r) =>
        child.once("exit", (code, sig) => r([code, sig])),
      );
      abort.abort();
      const [code, sig] = await exited;
      assert.equal(code, null);
      assert.equal(sig, "SIGTERM");
      await new Promise((r) => setImmediate(r));
      assert.equal(fired.length, 30);
      assert.ok(!fired.includes("removed"), "off removes a listener");
      assert.equal(onCalls, 1);
      assert.deepEqual(
        warnings.filter((w) => w.includes("MaxListenersExceeded")),
        [],
        "the child never gets more than its own listener",
      );
    } finally {
      process.off("warning", onWarning);
    }
  });
});
