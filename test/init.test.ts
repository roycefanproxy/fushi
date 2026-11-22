// `fushi init` (genericity plan §5.2, PR 15): a persona set up from nothing in a temp FUSHI_HOME, through the
// Lark module on a fake Lark platform (the credentials check and the owner's DM go through the real adapter
// code, offline), a fake machine, and a stubbed `fushi install`. The files it writes pass the real
// `fushid --check` and carry `schemaVersion: 1`; a re-run keeps them; `--step` re-runs one step and a second
// time changes nothing; a sandbox that doesn't run stops it; no credential is ever printed; nothing is written
// outside the home before the install step.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { larkAdapterModule } from "../src/adapters/lark/index.ts";
import type { Env } from "../src/cli/context.ts";
import type { InitDeps, InitSystem } from "../src/cli/initdeps.ts";
import { run } from "../src/cli/main.ts";
import { type Paths, resolvePaths } from "../src/core/config/load.ts";
import { SANDBOX_EXEC } from "../src/core/manifests/sandbox.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { GIB } from "../src/core/workspace/disk.ts";
import { FAST, FakeIo } from "./support/cli-world.ts";
import { FakeLarkPlatform } from "./support/lark-platform.ts";

const APP_ID = "cli_0123456789abcdef";
const SECRET = "s3cret-VALUE-never-shown-9f8e7d";
const CODE = "fushi-424242";
const ROOT = join(import.meta.dirname, "..");

/** FakeIo that tells the test each line as it's printed (to send the DM once init waits for it). */
class WatchIo extends FakeIo {
  onOut: ((line: string) => void) | undefined;
  override out(line: string): void {
    super.out(line);
    this.onOut?.(line);
  }
}

interface World {
  root: string;
  paths: Paths;
  platform: FakeLarkPlatform;
  runs: string[][];
  installs: Array<{ yes: boolean; outside: string[] }>;
  sandboxWorks: boolean;
}

function world(): World {
  const root = mkdtempSync(join(tmpdir(), "finit-"));
  mkdirSync(join(root, "in"));
  return {
    root,
    paths: resolvePaths(join(root, "home"), "fushi"),
    platform: new FakeLarkPlatform(),
    runs: [],
    installs: [],
    sandboxWorks: true,
  };
}

function answers(w: World, text: string): string {
  const f = join(w.root, "in", `answers-${readdirSync(join(w.root, "in")).length}.yaml`);
  writeFileSync(f, text);
  return f;
}

/** Every file and folder under `dir`, relative to it. */
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out.push(relative(base, p));
    if (e.isDirectory()) out.push(...walk(p, base));
  }
  return out.sort();
}

function system(w: World): InitSystem {
  return {
    platform: "darwin",
    nodeVersion: "26.11.0",
    find: (p) => (p === "resvg" ? undefined : `/usr/bin/${p}`),
    run: async (argv) => {
      w.runs.push([...argv]);
      if (argv[0] === SANDBOX_EXEC)
        return w.sandboxWorks
          ? { code: 0, stdout: "", stderr: "" }
          : { code: 71, stdout: "", stderr: "sandbox_apply: Operation not permitted" };
      if (argv[1] === "auth") return { code: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
    freeBytes: () => 80 * GIB,
  };
}

async function init(
  w: World,
  args: string[],
  o: { io?: FakeIo; secret?: string; dmFrom?: Array<{ union: string; text: string }> } = {},
) {
  const io = o.io ?? new WatchIo(o.secret !== undefined ? { secret: o.secret } : {});
  const platform = w.platform;
  if (io instanceof WatchIo)
    io.onOut = (line) => {
      if (!line.startsWith("Connected.")) return;
      // The owner (and anyone else first) sends the bot a DM once init waits for it.
      setTimeout(async () => {
        let n = 0;
        for (const dm of o.dmFrom ?? [])
          await platform.message({
            id: `om_dm_${++n}`,
            chat: `oc_dm_${dm.union}`,
            chatType: "p2p",
            sender: { union: dm.union, open: `ou_${dm.union}` },
            content: { text: dm.text },
          });
      }, 5);
    };
  const deps: Partial<InitDeps> = {
    modules: { adapters: { lark: larkAdapterModule({ sdk: platform.sdk() }) }, defaultAdapter: "lark" },
    system: system(w),
    install: async (yes) => {
      // What exists outside the FUSHI home at this point (the test's own answers files excepted).
      const outside = walk(w.root).filter(
        (p) => p !== "home" && !p.startsWith("home/") && !p.startsWith("in"),
      );
      w.installs.push({ yes, outside });
      return 0;
    },
    code: () => CODE,
    lookupMs: 3_000,
    verifyMs: 2_000,
  };
  const env: Env = {
    io,
    paths: w.paths,
    version: "0.1.0",
    client: FAST,
    runtime: {
      home: w.paths.home,
      persona: w.paths.persona,
      socketFile: w.paths.socketFile,
      registryFile: w.paths.registryFile,
      override: w.paths.home,
    },
    init: deps,
  };
  const code = await run(["init", ...args], env);
  return { code, out: io.outLines, err: io.errLines, io };
}

const FRESH = `adapter: lark
values:
  LARK_APP_ID: ${APP_ID}
owner: lookup
packs: [git, knowledge]
`;

const OWNER_DM = [
  { union: "on_stranger", text: "hello there" },
  { union: "on_owner", text: `here it is: ${CODE}` },
];

/** A release in `app/current`, as a deploy leaves it (what `fushi install` needs). */
function deploy(w: World): void {
  const slot = join(w.paths.appDir, "0123456789ab");
  mkdirSync(join(slot, "src", "daemon"), { recursive: true });
  writeFileSync(join(slot, "src", "daemon", "main.ts"), "// slot\n");
  symlinkSync(slot, join(w.paths.appDir, "current"));
}

/** A fresh, scripted run with a release deployed: what most tests start from. */
async function fresh(w: World) {
  deploy(w);
  const r = await init(w, ["--yes", "--from", answers(w, FRESH)], { secret: SECRET, dmFrom: OWNER_DM });
  assert.equal(r.code, 0, [...r.out, ...r.err].join("\n"));
  return r;
}

/** `fushid --check` from this tree, against the temp home. */
async function fushidCheck(paths: Paths) {
  const r = await spawnProcess([process.execPath, join(ROOT, "src/daemon/main.ts"), "--check"], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    set: { FUSHI_HOME: paths.home },
    cwd: ROOT,
    timeoutMs: 60_000,
  });
  return { code: r.exitCode, text: `${r.stdout.text}${r.stderr.text}` };
}

const everything = (r: { out: string[]; err: string[]; io: FakeIo }) =>
  [...r.out, ...r.err, ...r.io.asked, ...r.io.prompts, r.io.written].join("\n");

const backups = (p: Paths) =>
  [...readdirSync(p.personaDir), ...readdirSync(p.home)].filter((f) => f.endsWith(".bak")).sort();

describe("fushi init", { concurrency: true }, () => {
  it("a fresh scripted run writes files that pass fushid --check, with schemaVersion: 1", async () => {
    const w = world();
    const r = await fresh(w);
    const config = readFileSync(w.paths.personaConfigFile, "utf8");
    const acl = readFileSync(w.paths.aclFile, "utf8");
    assert.match(config, /^schemaVersion: 1$/m);
    assert.match(config, /^adapter: lark$/m);
    assert.match(config, /^packs: \[git, knowledge\]$/m);
    assert.match(acl, /^schemaVersion: 1$/m);
    // The owner is the DM's verified sender carrying the code, not the stranger who wrote first.
    assert.match(acl, /id: "lark:on_owner"/);
    assert.match(acl, /tenantId: "lark:tenant_home"/);
    assert.doesNotMatch(acl, /on_stranger/);
    assert.match(acl, /^chats: \[\]$/m);
    assert.equal(statSync(w.paths.aclFile).mode & 0o777, 0o600);
    assert.equal(statSync(w.paths.personaConfigFile).mode & 0o777, 0o600);
    assert.equal(statSync(w.paths.secretsFile).mode & 0o777, 0o600);
    assert.equal(statSync(w.paths.secretsDir).mode & 0o777, 0o700);
    assert.equal(
      readFileSync(w.paths.secretsFile, "utf8"),
      `LARK_APP_ID=${APP_ID}\nLARK_APP_SECRET=${SECRET}\n`,
    );
    assert.ok(!existsSync(w.paths.reposFile), "no repos given: no repos.yaml");
    // The credentials were checked by one read-only call; nothing was sent.
    assert.ok(w.platform.calls.some((c) => c.api === "bot.info"));
    assert.ok(!w.platform.calls.some((c) => /^message\.|^image\./.test(c.api)));
    assert.ok(r.out.some((l) => l.includes('the bot is "FUSHI"')));
    assert.ok(r.out.some((l) => l === "ok   sandbox: /usr/bin/sandbox-exec runs a sandboxed command"));
    assert.ok(r.out.some((l) => l.startsWith("warn resvg: optional, not found")));
    assert.ok(r.out.some((l) => l.startsWith("Checked as fushid --check reads them: config ok")));
    // The real fushid --check, from this tree.
    const check = await fushidCheck(w.paths);
    assert.equal(check.code, 0, check.text);
    assert.match(check.text, /config ok \(persona fushi, 0 chats, 0 repos\)/);
    assert.doesNotMatch(check.text, /limited start/);
    assert.equal(w.installs.length, 1);
    assert.equal(w.installs[0]?.yes, true);
  });

  it("writes nothing outside the home before the install step", async () => {
    const w = world();
    await fresh(w);
    assert.deepEqual(w.installs[0]?.outside, [], "nothing outside the home when install starts");
    // What ran on the machine: the sandbox check and the login check, never launchctl.
    assert.deepEqual(
      w.runs.map((a) => a.slice(0, 2).join(" ")),
      [`${SANDBOX_EXEC} -p`, "/usr/bin/claude auth"],
    );
    // FUSHI's own Claude folder, not the owner's.
    assert.ok(existsSync(w.paths.claudeConfigDir));
  });

  it("never prints a credential, and refuses one in the answers file", async () => {
    const w = world();
    const r = await fresh(w);
    assert.ok(!everything(r).includes(SECRET), "the secret appears in no output");
    assert.ok(r.io.prompts.some((p) => p.includes("typing is hidden")));
    for (const f of [w.paths.personaConfigFile, w.paths.aclFile])
      assert.ok(!readFileSync(f, "utf8").includes(SECRET));
    // A credential in --from is refused, without its value.
    const w2 = world();
    const bad = answers(w2, `values:\n  LARK_APP_ID: ${APP_ID}\n  LARK_APP_SECRET: ${SECRET}\n`);
    const r2 = await init(w2, ["--yes", "--from", bad]);
    assert.equal(r2.code, 2);
    assert.match(r2.err.join("\n"), /LARK_APP_SECRET is a credential: it never goes in a file of answers/);
    assert.ok(!everything(r2).includes(SECRET));
    assert.ok(!existsSync(w2.paths.secretsFile));
    // Credentials the platform refuses: the reason, never the value, and nothing stored.
    const w3 = world();
    w3.platform.botInfoMode = "denied";
    const r3 = await init(w3, ["--yes", "--from", answers(w3, FRESH)], { secret: SECRET });
    assert.equal(r3.code, 1);
    assert.ok(r3.out.some((l) => l.includes("The credentials didn't work: Lark code 99991663")));
    assert.ok(!everything(r3).includes(SECRET));
    assert.ok(!existsSync(w3.paths.secretsFile));
  });

  it("a re-run keeps the existing files: with --yes, and pressing Enter at each question", async () => {
    const w = world();
    await fresh(w);
    const before = {
      config: readFileSync(w.paths.personaConfigFile, "utf8"),
      acl: readFileSync(w.paths.aclFile, "utf8"),
      secrets: readFileSync(w.paths.secretsFile, "utf8"),
    };
    // --yes keeps every file; the secret isn't asked again (none on stdin).
    const r = await init(w, ["--yes", "--from", answers(w, FRESH)]);
    assert.equal(r.code, 0, [...r.out, ...r.err].join("\n"));
    assert.ok(r.out.some((l) => l.startsWith("Keeping ") && l.endsWith("config.yaml.")));
    assert.ok(r.out.some((l) => l.startsWith("Keeping ") && l.endsWith("acl.yaml.")));
    assert.ok(r.out.some((l) => l.includes("are unchanged")));
    // Interactive: Enter keeps config.yaml, acl.yaml, the app ID, the secret, the domain; no repo; no install.
    const io = new WatchIo({ interactive: true, answers: ["", "", "", "", "", "", "n"] });
    const r2 = await init(w, [], { io });
    assert.equal(r2.code, 0, [...r2.out, ...r2.err].join("\n"));
    assert.ok(io.asked.some((q) => q.includes("config.yaml exists: keep it as it is? [Y/n]")));
    assert.ok(io.asked.some((q) => q.includes("LARK_APP_SECRET is set: keep it? [Y/n]")));
    assert.equal(io.prompts.length, 0, "the kept secret isn't asked for");
    assert.equal(readFileSync(w.paths.personaConfigFile, "utf8"), before.config);
    assert.equal(readFileSync(w.paths.aclFile, "utf8"), before.acl);
    assert.equal(readFileSync(w.paths.secretsFile, "utf8"), before.secrets);
    assert.deepEqual(backups(w.paths), []);
  });

  it("--step re-runs one step, writes its file with a backup, and a second time changes nothing", async () => {
    const w = world();
    await fresh(w);
    const config = readFileSync(w.paths.personaConfigFile, "utf8");
    const acl = readFileSync(w.paths.aclFile, "utf8");
    const runs = w.runs.length;
    const installs = w.installs.length;
    const other = answers(w, `owner: { id: "lark:on_other", tenantId: "lark:tenant_home" }\n`);
    const r = await init(w, ["--step", "owner", "--yes", "--from", other]);
    assert.equal(r.code, 0, [...r.out, ...r.err].join("\n"));
    assert.equal(w.runs.length, runs, "no preflight");
    assert.equal(w.installs.length, installs, "no install");
    assert.ok(
      r.out.some((l) => /^ {2}\+\s+id: "lark:on_other"$/.test(l)),
      r.out.join("\n"),
    );
    assert.match(readFileSync(w.paths.aclFile, "utf8"), /id: "lark:on_other"/);
    assert.equal(readFileSync(w.paths.personaConfigFile, "utf8"), config, "config.yaml untouched");
    const baks = backups(w.paths);
    assert.equal(baks.length, 1);
    assert.match(baks[0] ?? "", /^acl\.yaml\.pre-init-\d{8}T\d{6}Z\.bak$/);
    assert.equal(
      readFileSync(join(w.paths.personaDir, baks[0] ?? ""), "utf8"),
      acl,
      "the backup is the old file",
    );
    // Again, the same answer: nothing changes, no new backup.
    const after = readFileSync(w.paths.aclFile, "utf8");
    const r2 = await init(w, ["--step", "owner", "--yes", "--from", other]);
    assert.equal(r2.code, 0);
    assert.ok(r2.out.some((l) => l.startsWith("acl.yaml: unchanged")));
    assert.equal(readFileSync(w.paths.aclFile, "utf8"), after);
    assert.deepEqual(backups(w.paths), baks);
    // A step re-run on its own: packs, then the review alone.
    const r3 = await init(w, ["--step", "packs", "--yes", "--from", answers(w, "packs: [knowledge]\n")]);
    assert.equal(r3.code, 0, [...r3.out, ...r3.err].join("\n"));
    assert.match(readFileSync(w.paths.personaConfigFile, "utf8"), /^packs: \[knowledge\]$/m);
    const r4 = await init(w, ["--step", "review", "--yes"]);
    assert.equal(r4.code, 0);
    assert.ok(r4.out.includes("Nothing to write."));
    const check = await fushidCheck(w.paths);
    assert.equal(check.code, 0, check.text);
  });

  it("edits an older file in place: schemaVersion added, comments, chats and other keys kept", async () => {
    const w = world();
    mkdirSync(w.paths.personaDir, { recursive: true });
    writeFileSync(
      w.paths.personaConfigFile,
      "# my notes\nsessions:\n  internalHosts: [wiki.example.com] # ours\npacks: [git]\n",
      { mode: 0o600 },
    );
    writeFileSync(
      w.paths.aclFile,
      'owner: { id: "lark:on_owner", tenantId: "lark:tenant_home" }\nchats:\n  - { id: "lark:oc_team", kind: team, mode: mention, answer: everyone } # the team\n',
      { mode: 0o600 },
    );
    const r = await init(w, ["--step", "packs", "--yes", "--from", answers(w, "packs: [git, knowledge]\n")]);
    assert.equal(r.code, 0, [...r.out, ...r.err].join("\n"));
    const config = readFileSync(w.paths.personaConfigFile, "utf8");
    assert.match(config, /^# my notes$/m);
    assert.match(config, /internalHosts: \[wiki\.example\.com\] # ours/);
    assert.match(config, /^schemaVersion: 1$/m);
    assert.match(config, /^packs: \[git, knowledge\]$/m);
    const other = answers(w, `owner: { id: "lark:on_other", tenantId: "lark:tenant_home" }\n`);
    const r2 = await init(w, ["--step", "owner", "--yes", "--from", other]);
    assert.equal(r2.code, 0, [...r2.out, ...r2.err].join("\n"));
    const acl = readFileSync(w.paths.aclFile, "utf8");
    assert.match(acl, /^schemaVersion: 1$/m);
    assert.match(acl, /lark:on_other/);
    assert.match(acl, /id: "lark:oc_team".*# the team/);
    assert.equal(backups(w.paths).length, 2);
    const check = await fushidCheck(w.paths);
    assert.equal(check.code, 0, check.text);
    assert.match(check.text, /1 chats/);
  });

  it("a sandbox that doesn't run stops init before anything is written", async () => {
    const w = world();
    w.sandboxWorks = false;
    const r = await init(w, ["--yes", "--from", answers(w, FRESH)], { secret: SECRET });
    assert.equal(r.code, 1);
    assert.ok(r.out.some((l) => l.startsWith("FAIL sandbox: /usr/bin/sandbox-exec didn't run")));
    assert.match(r.err.join("\n"), /Fix the FAIL lines above/);
    assert.ok(!existsSync(w.paths.home), "the home isn't even made");
    assert.equal(w.installs.length, 0);
  });

  it("adds repos read only and owner-only, and the install step waits for a deployed release", async () => {
    const w = world();
    const r0 = await init(w, ["--yes", "--from", answers(w, `${FRESH}install: false\n`)], {
      secret: SECRET,
      dmFrom: OWNER_DM,
    });
    assert.equal(r0.code, 0);
    assert.ok(r0.out.some((l) => l.startsWith("Install: left for later.")));
    assert.equal(w.installs.length, 0);
    const r = await init(w, [
      "--step",
      "repos",
      "--yes",
      "--from",
      answers(w, "repos:\n  - { id: app, remote: 'git@example.com:team/app.git' }\n"),
    ]);
    assert.equal(r.code, 0, [...r.out, ...r.err].join("\n"));
    const repos = readFileSync(w.paths.reposFile, "utf8");
    assert.match(repos, /id: app/);
    assert.match(repos, /allow: read/);
    assert.match(repos, /groupRead: false/);
    assert.match(repos, /defaultBranch: main/);
    const check = await fushidCheck(w.paths);
    assert.equal(check.code, 0, check.text);
    assert.match(check.text, /1 repos/);
    // No release deployed: the install step says so and stops there.
    const installs = w.installs.length;
    const r2 = await init(w, ["--step", "install", "--yes"]);
    assert.equal(r2.code, 0);
    assert.ok(r2.out.some((l) => l.startsWith("No release is deployed at")));
    assert.equal(w.installs.length, installs);
    // A deployed release: the stubbed `fushi install` runs.
    deploy(w);
    const r3 = await init(w, ["--step", "install", "--yes"]);
    assert.equal(r3.code, 0);
    assert.equal(w.installs.length, installs + 1);
  });

  it("asks nothing without a terminal unless --yes, and names a missing answer", async () => {
    const w = world();
    const r = await init(w, []);
    assert.equal(r.code, 2);
    assert.match(r.err.join("\n"), /there's no terminal to ask on: pass --yes/);
    const r2 = await init(w, ["--yes"], { secret: SECRET });
    assert.equal(r2.code, 2);
    assert.match(r2.err.join("\n"), /values\.LARK_APP_ID: no answer/);
    const r3 = await init(w, ["--step", "nope"]);
    assert.equal(r3.code, 2);
    assert.match(r3.err.join("\n"), /--step: one of preflight, persona, adapter, owner/);
    const r4 = await init(w, ["--yes", "--from", answers(w, "persona: other\n")]);
    assert.equal(r4.code, 2);
    assert.match(r4.err.join("\n"), /this release runs one persona, "fushi"/);
  });

  it("fushi help init lists the steps and options", async () => {
    const w = world();
    const io = new FakeIo();
    const code = await run(["help", "init"], {
      io,
      paths: w.paths,
      version: "0.1.0",
    });
    assert.equal(code, 0);
    const text = io.outLines.join("\n");
    assert.match(text, /fushi init \[--step <name>\] \[--from <answers.yaml>\] \[--yes\]/);
    assert.match(text, /preflight, persona, adapter, owner, chats, repos, packs, review or install/);
  });
});
