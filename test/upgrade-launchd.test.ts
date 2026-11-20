// The real-restart test (upgrade walkthrough §2.7): a real LaunchAgent under a throwaway test label, the
// launcher `fushi install` renders, and slots exported from a temp repo tagged v9.0.0…v9.0.3. Each slot's
// `src/daemon/main.ts` is a stand-in fushid: it runs the real trial (src/core/upgrade/trial.ts) with a fake
// chat that reports itself connected (or never, or crashes at start, per a marker in the slot), and exits
// 75 when asked to restart, as fushid does. Trial times are shortened by environment.
//
// A `[mac]` test: `pnpm test:mac` sets FUSHI_LIVE_LAUNCHD=1, so it runs in CI's mac job (a GitHub macOS
// runner has the logged-in user's GUI launchd domain) and wherever the [mac] tests run; a plain `pnpm test`
// on a Mac leaves it out, and so does a Mac whose sandbox can't apply another (a coding session's). By hand:
// FUSHI_LIVE_LAUNCHD=1 pnpm test:files test/upgrade-launchd.test.ts. It never touches ~/.fushi or
// ~/Library/LaunchAgents: the plist lives in a temp folder and is bootstrapped from there under a throwaway
// label (`fushi.fushid.launchdtest<pid>`), booted out and removed at the end.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { renderPlist } from "../src/cli/launchd.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { readState, setLink, type UpgradeState, writeState } from "../src/core/upgrade/files.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";

const LIVE = process.env.FUSHI_LIVE_LAUNCHD === "1" && process.platform === "darwin";
const ROOT = resolve(import.meta.dirname, "..");
const PERSONA = `launchdtest${process.pid}`;
const LABEL = `fushi.fushid.${PERSONA}`;
const UID = process.getuid?.() ?? 0;
const DOMAIN = `gui/${UID}`;

async function run(argv: string[], cwd?: string) {
  const r = await spawnProcess(argv, {
    env: { kind: "allowlist" },
    set: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    secrets: new Map(),
    ...(cwd ? { cwd } : {}),
    timeoutMs: 60_000,
  });
  return { code: r.exitCode, out: r.stdout.text.trim(), err: r.stderr.text.trim() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The stand-in fushid: the real trial, a fake chat, exit 75 on SIGTERM (a restart). */
const STUB = (trialModule: string) => `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Trial } from ${JSON.stringify(trialModule)};
const root = resolve(import.meta.dirname, "..", "..");
const home = process.env.FUSHI_HOME;
const rel = JSON.parse(readFileSync(join(root, ".fushi-release.json"), "utf8"));
const log = (line) => appendFileSync(join(home, "events.log"), \`\${line} \${rel.tag} \${process.pid}\\n\`);
if (existsSync(join(root, "CRASH"))) { log("crash"); process.exit(1); }
process.on("SIGTERM", () => { log("restart"); process.exit(75); });
const trial = new Trial({
  home, appDir: join(home, "app"), root, commit: rel.commit,
  via: process.env.FUSHI_START_VIA,
  confirmMs: Number(process.env.FUSHI_TRIAL_CONFIRM_MS), giveUpMs: Number(process.env.FUSHI_TRIAL_GIVEUP_MS),
  promoted: () => log("promoted"),
  gaveUp: () => { log("gave_up"); process.exit(75); },
});
const on = trial.start();
log(on ? "trial" : "running");
if (!existsSync(join(root, "NOCONNECT"))) setTimeout(() => trial.connected(), 300);
setInterval(() => {}, 1000);
`;

describe("[mac] upgrade: the real LaunchAgent (FUSHI_LIVE_LAUNCHD=1)", {
  skip: (!LIVE && "set FUSHI_LIVE_LAUNCHD=1 on the Mac (pnpm test:mac does)") || NO_REAL_SANDBOX,
}, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fushi-launchd-")));
  const app = join(home, "app");
  const plist = join(home, `${LABEL}.plist`);
  const slots = new Map<string, { slot: string; commit: string }>();

  after(async () => {
    if (!LIVE) return;
    await run(["launchctl", "bootout", `${DOMAIN}/${LABEL}`]);
    rmSync(home, { recursive: true, force: true });
  });

  const events = () =>
    existsSync(join(home, "events.log")) ? readFileSync(join(home, "events.log"), "utf8") : "";
  async function until(what: string, fn: () => boolean, ms = 60_000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await sleep(250);
    }
    assert.fail(`timed out waiting for ${what}; events:\n${events()}`);
  }
  async function pid(): Promise<number | undefined> {
    const r = await run(["launchctl", "print", `${DOMAIN}/${LABEL}`]);
    const m = r.out.match(/^\s*pid = (\d+)/m);
    return m ? Number(m[1]) : undefined;
  }
  const current = () => readlinkSync(join(app, "current"));
  /** A switch to `tag`, as fushid writes it: state.json `switching`, then `next`. */
  function switchTo(id: string, tag: string): void {
    const to = slots.get(tag) as { slot: string; commit: string };
    const from = [...slots.entries()].find(([, s]) => s.slot === current());
    const st: UpgradeState = {
      id,
      state: "switching",
      from: { commit: from?.[1].commit ?? "0".repeat(40), version: from?.[0] ?? "?" },
      to: { tag, commit: to.commit, version: tag, slot: to.slot },
      direction: "up",
      mode: "now",
      switchedAt: new Date().toISOString(),
    };
    writeState(home, st);
    setLink(app, "next", to.slot);
  }
  async function restart(): Promise<void> {
    const p = await pid();
    if (p) process.kill(p, "SIGTERM");
  }

  it("setup: slots v9.0.0…v9.0.3 from a tagged repo, the launcher's plist bootstrapped", async () => {
    const repo = join(home, "origin");
    mkdirSync(join(repo, "src", "daemon"), { recursive: true });
    assert.equal((await run(["git", "init", "-q", "-b", "main", repo])).code, 0);
    writeFileSync(
      join(repo, "src", "daemon", "main.ts"),
      STUB(join(ROOT, "src", "core", "upgrade", "trial.ts")),
    );
    writeFileSync(join(repo, "package.json"), '{"name":"fushi","type":"module"}\n');
    for (const [i, marker] of ["", "", "CRASH", "NOCONNECT"].entries()) {
      for (const f of ["CRASH", "NOCONNECT"]) rmSync(join(repo, f), { force: true });
      if (marker) writeFileSync(join(repo, marker), "");
      writeFileSync(join(repo, "VERSION"), `9.0.${i}\n`);
      await run(["git", "-C", repo, "add", "-A"]);
      await run(["git", "-C", repo, "commit", "-qm", `v9.0.${i}`]);
      await run(["git", "-C", repo, "tag", "-a", "-m", `v9.0.${i}`, `v9.0.${i}`]);
      const commit = (await run(["git", "-C", repo, "rev-parse", "HEAD"])).out;
      const slot = join(app, commit.slice(0, 12));
      mkdirSync(slot, { recursive: true });
      assert.equal(
        (await run(["sh", "-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "sh", repo, `v9.0.${i}`, slot]))
          .code,
        0,
      );
      writeFileSync(
        join(slot, ".fushi-release.json"),
        JSON.stringify({ commit, describe: `v9.0.${i}`, tag: `v9.0.${i}` }),
      );
      slots.set(`v9.0.${i}`, { slot, commit });
    }
    symlinkSync(slots.get("v9.0.0")?.slot as string, join(app, "current"));
    mkdirSync(join(home, "logs"), { recursive: true });
    const text = renderPlist({
      persona: PERSONA,
      node: process.execPath,
      fushiHome: home,
      fushiHomeOverride: home,
    })
      .replace(
        "    <key>FUSHI_HOME</key>",
        "    <key>FUSHI_TRIAL_CONFIRM_MS</key>\n    <string>3000</string>\n    <key>FUSHI_TRIAL_GIVEUP_MS</key>\n    <string>8000</string>\n    <key>FUSHI_HOME</key>",
      )
      .replace("<integer>30</integer>", "<integer>2</integer>");
    writeFileSync(plist, text);
    const b = await run(["launchctl", "bootstrap", DOMAIN, plist]);
    assert.equal(b.code, 0, b.err);
    await until("v9.0.0 running", () => /running v9\.0\.0/.test(events()));
  });

  it("(1) v9.0.1 starts from next, promotes itself, and current moves", async () => {
    switchTo("u1", "v9.0.1");
    await restart();
    await until("v9.0.1 promoted", () => /promoted v9\.0\.1/.test(events()));
    assert.equal(current(), slots.get("v9.0.1")?.slot);
    assert.equal(existsSync(join(app, "next")), false);
    assert.equal(readState(home, "u1")?.state, "promoted");
  });

  it("(2) v9.0.2 exits 1 at start: the next start is current, and the switch is left not confirmed", async () => {
    const before = events().length;
    switchTo("u2", "v9.0.2");
    await restart();
    await until("crash then current", () =>
      /crash v9\.0\.2[\s\S]*running v9\.0\.1/.test(events().slice(before)),
    );
    assert.equal(current(), slots.get("v9.0.1")?.slot);
    assert.equal(
      readState(home, "u2")?.state,
      "switching",
      "the old version reports it (it never ran its trial)",
    );
  });

  it("(3) v9.0.3 never connects: it gives up, exits 75, and current runs", async () => {
    const before = events().length;
    switchTo("u3", "v9.0.3");
    await restart();
    await until("gave up then current", () =>
      /gave_up v9\.0\.3[\s\S]*running v9\.0\.1/.test(events().slice(before)),
    );
    assert.equal(readState(home, "u3")?.state, "not_confirmed");
    assert.equal(current(), slots.get("v9.0.1")?.slot);
  });

  it("(4) kill -9 of a trial before its promotion: current runs next", async () => {
    const before = events().length;
    switchTo("u4", "v9.0.0");
    await restart();
    await until("v9.0.0 on trial", () => /trial v9\.0\.0/.test(events().slice(before)));
    const p = await pid();
    if (p) process.kill(p, "SIGKILL");
    await until("current again", () => /running v9\.0\.1/.test(events().slice(before)));
    assert.equal(current(), slots.get("v9.0.1")?.slot);
  });

  it("(5) next pointing at a missing folder: one exit 78, then current", async () => {
    const before = events().length;
    setLink(app, "next", join(app, "000000000000"));
    await restart();
    await until("current after 78", () => /running v9\.0\.1/.test(events().slice(before)));
    assert.equal(existsSync(join(app, "next")), false);
  });

  it("(6) a kickstart -k at each step lands on current or a fresh trial, never a half state", async () => {
    for (const step of ["before next", "after next"]) {
      const before = events().length;
      if (step === "after next") switchTo("u6", "v9.0.0");
      assert.equal((await run(["launchctl", "kickstart", "-k", `${DOMAIN}/${LABEL}`])).code, 0);
      await until(`a start (${step})`, () => /(running|trial) v9\.0\.\d/.test(events().slice(before)));
      const target = current();
      assert.ok(
        [...slots.values()].some((s) => s.slot === target),
        "current names a whole slot",
      );
    }
  });
});
