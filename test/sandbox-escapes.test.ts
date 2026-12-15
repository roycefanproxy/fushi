// No sandboxed command gets a program run, or a question answered, outside its sandbox, nor leaves one to run
// later (`baseProfile` in src/core/manifests/sandbox.ts, `(deny default)` in every profile FUSHI builds;
// every manifest call writes only its own temp folder and the folders it declares, none of which may be or
// hold a start-up file or a PATH folder, run.ts `writeScope`). Under `(allow default)` a command could ask
// LaunchServices to open an app: `open -n` starts it as the user, outside the sandbox, where it reads FUSHI's
// registry and secrets, reaches any host and the console socket. Spotlight's `mds` answers a query from its
// own index by its own rights. The Keychain's `securityd` answers `security find-generic-password` for the
// item `security` made, FUSHI's Claude login among them. `cfprefsd` writes another app's preferences for the
// caller (a Terminal profile's start command runs when the owner opens it), and a shell or git start-up file
// runs on the owner's next shell or git command.
//
// Each `[mac]` case runs a real command under the real profile of one runner: a typed tool (with hosts, and
// with a write scope), a passthrough tool, fushid's version probe, a setup step and the image tool; and, for
// LaunchServices, the Bash of an owner, a group and a coding session, in the real CLI's sandbox as FUSHI
// configures it. A control outside any sandbox shows the same launch, query, read or write works, so a refusal
// is the sandbox's. Only scratch things are used and removed: an app (unregistered from LaunchServices, any
// process it started killed), a keychain file of its own, a preferences domain of its own, a home folder of
// its own.
import assert from "node:assert/strict";
import {
  copyFileSync,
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
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sandboxedRunner } from "../src/core/adapter/imagetool.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  macSandbox,
  parseToolsYaml,
  type RunOptions,
  runProbe,
  runTool,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import {
  baseProfile,
  KEYCHAIN_PROGRAM,
  KEYCHAIN_SERVICES,
  SANDBOX_EXEC,
  seatbeltProfile,
} from "../src/core/manifests/sandbox.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { setupProfile } from "../src/core/workspace/setup.ts";
import { approve, brief, world as codingWorld, session } from "./support/coding-world.ts";
import { sandboxedBash } from "./support/real-cli.ts";
import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";
import {
  ALICE,
  codingStarted,
  dm,
  finish,
  grp,
  harness,
  restarted,
  started,
} from "./support/sessions-world.ts";

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const run = (argv: string[], o: { input?: string; timeoutMs?: number } = {}) =>
  spawnProcess(argv, {
    env: { kind: "allowlist" },
    secrets: new Map(),
    baseEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir() },
    timeoutMs: o.timeoutMs ?? 30_000,
    ...(o.input === undefined ? {} : { input: o.input }),
  });

const plist = (name: string, id: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${name}</string>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`;

/** Apps made here, unregistered and their processes killed when the file ends. */
const apps: string[] = [];
after(async () => {
  for (const app of apps) {
    await run(["/usr/bin/pkill", "-f", `${app}/Contents/MacOS/`]);
    await run([LSREGISTER, "-u", app]);
  }
});

let seq = 0;
/**
 * An app in `dir` whose program, started, writes `escaped` to the file it returns. That file is outside every
 * sandbox's writable folders: only a program running outside the sandbox writes it.
 */
function app(dir: string): { app: string; out: string } {
  const n = `Esc${process.pid}x${++seq}`;
  const app = join(dir, `${n}.app`);
  const out = join(mkdtempSync(join(tmpdir(), "fushi-esc-out-")), "escaped.txt");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), plist(n, `test.fushi.escape.${n.toLowerCase()}`));
  writeFileSync(join(app, "Contents", "MacOS", n), `#!/bin/sh\necho escaped > "${out}"\n`, { mode: 0o755 });
  apps.push(app);
  return { app, out };
}

/** Whether `out` appears within `ms` (a launched app writes it within a second or two). */
async function appears(out: string, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(250)) if (existsSync(out)) return true;
  return existsSync(out);
}

/** Checks that none of the `outs` files appear within `ms` (earlier launches are watched longer than `ms`). */
async function noneAppear(outs: ReadonlyArray<readonly [string, string]>, ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(250)) {
    for (const [label, out] of outs) assert.equal(existsSync(out), false, label);
  }
  for (const [label, out] of outs) assert.equal(existsSync(out), false, label);
}

/** A node script: `launch <app>` opens it in the background, a new instance, and says how `open` ended. */
const LAUNCH = `
import { execFileSync } from "node:child_process";
const [, app] = process.argv.slice(2);
try { execFileSync("/usr/bin/open", ["-g", "-n", app], { stdio: "pipe" }); console.log("open ok"); }
catch (e) { console.log("open failed " + (e.status ?? e.code)); }
`;

function places() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-esc-")));
  const home = join(root, "h");
  const fushi = join(home, ".fushi");
  const tree = join(fushi, "worktrees", "demo", "t");
  const cache = join(fushi, "caches", "demo");
  for (const d of [tree, cache, join(home, ".cache", "probe"), join(root, "bin")])
    mkdirSync(d, { recursive: true });
  const launch = join(root, "bin", "launch.mjs");
  writeFileSync(launch, `#!${process.execPath}\n${LAUNCH}`, { mode: 0o755 });
  return { root, home, fushi, tree, cache, launch };
}

const skip = NO_REAL_SANDBOX || NO_LOOPBACK;

describe("[mac] LaunchServices starts nothing for a sandboxed command, in any runner", { skip }, () => {
  it("the control: outside any sandbox, the same launch starts the app", async () => {
    const p = places();
    const a = app(p.root);
    const r = await run([p.launch, "launch", a.app]);
    assert.equal(r.stdout.text.trim(), "open ok");
    assert.ok(await appears(a.out, 10_000), "the app ran");
  });

  it("a typed tool (with and without hosts, and with a write scope), a passthrough tool, fushid's version probe, a setup step and the image tool", async () => {
    const p = places();
    const db = openRegistry(join(p.root, "r.sqlite"));
    const options: RunOptions = {
      repos: { repos: [] },
      secrets: new Map(),
      audit: new AuditLog(db),
      actor: "s1",
      baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
      homes: { home: p.home, fushiHome: p.fushi },
      ownerPath: undefined,
      sandbox: macSandbox(),
    };
    const outs: Array<[string, string]> = [];
    const tool = (over: Record<string, unknown>) =>
      ToolSpec.parse({
        name: "launch",
        description: "Opens an app.",
        args: { app: { type: "string", maxLen: 500 } },
        command: [p.launch, "launch", "{app}"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    for (const over of [{}, { hosts: ["api.example.com"] }, { writable: ["~/.cache/probe"] }]) {
      const a = app(p.root);
      const r = await runTool(tool(over), { app: a.app }, options);
      assert.equal(r.outcome, "ok", r.reason ?? "");
      assert.match(r.text, /^open failed/, JSON.stringify(over));
      outs.push([`nothing ran outside (${JSON.stringify(over)})`, a.out]);
    }
    const pass = ToolSpec.parse({
      name: "pass",
      description: "Opens an app.",
      command: [p.launch],
      timeoutMs: 20_000,
      cap: { bytes: 4096, lines: 20 },
      dataClass: "aggregate",
      profiles: ["owner"],
      passthrough: { allow: [["launch", "*"]] },
    });
    const a = app(p.root);
    const r = await runTool(pass, { argv: ["launch", a.app] }, options);
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.match(r.text, /^open failed/);
    outs.push(["nothing ran outside (passthrough)", a.out]);
    // The version probe of a program: its fixed argv.
    const a1 = app(p.root);
    const probed = await runProbe([p.launch, "launch", a1.app], {
      secrets: new Map(),
      timeoutMs: 20_000,
      homes: { home: p.home, fushiHome: p.fushi },
      ownerPath: undefined,
      sandbox: macSandbox(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
    });
    assert.ok("ran" in probed, JSON.stringify(probed));
    assert.match(probed.ran.stdout.text, /^open failed/);
    outs.push(["nothing ran outside (probe)", a1.out]);
    // A setup step: the profile setup builds for one, its tree the app's folder.
    const a2 = app(p.tree);
    const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi });
    const step = await run([SANDBOX_EXEC, "-p", profile, p.launch, "launch", a2.app]);
    assert.match(step.stdout.text, /^open failed/, step.stderr.text);
    outs.push(["nothing ran outside (setup step)", a2.out]);
    // The image tool: it runs only its own program, here `open` itself, with the app in its folder.
    const dir = mkdtempSync(join(tmpdir(), "fushi-esc-img-"));
    const a3 = app(dir);
    const image = sandboxedRunner({ secrets: () => new Map() });
    const img = await image(["/usr/bin/open", "-g", "-n", a3.app], dir);
    assert.ok(img, "the image tool ran it");
    assert.notEqual(img.exitCode, 0, img.stderr.text);
    outs.push(["nothing ran outside (image tool)", a3.out]);
    await noneAppear(outs, 4_000);
  });
});

describe("[mac] a session's Bash: LaunchServices, the Keychain and system services (the CLI's sandbox as FUSHI sets it)", {
  skip,
}, () => {
  // The CLI's profile allows LaunchServices and Apple events only with `sandbox.allowAppleEvents`, which
  // FUSHI never sets, and no settings file a session loads can set it. The CLI's own profile reaches
  // `securityd` (FUSHI can't take that away: the SDK only adds services), but `security` reads the keychain
  // file in its own process: a read deny of the folder holds. A coding session on the clone layout denies
  // `~/Library/Keychains` (its secrets row); a clean owner session reads the home, so it reads the item and
  // an SSH key (the residual of safeguards §8, until the owner decides how FUSHI keeps its login). Once it
  // read outside content its process restarts with credentials locked (owner decision 2026-12-05) and reads
  // neither. Combining LaunchServices, Keychain/SSH and XPC/Mach probes per sandbox config keeps every probe
  // while starting each CLI session once and sharing one negative launch wait.
  it("clean owner, group, tainted owner and coding (clone layout): LaunchServices, Keychain, SSH and system services", async (t) => {
    const outs: Array<[string, string]> = [];
    const h = harness();
    const owner = await started(h, "e1", dm("hi"));
    const group = await started(h, "g1", grp("hi"));
    await finish(h, owner.q, owner.sid);
    // The owner's next message quotes someone else's: the session is marked, its process restarted tainted.
    h.mgr.deliver("e1", dm("look", { quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" } }));
    const tainted = await restarted(h, owner.q, owner.sid);
    const key = join(mkdirs(join(h.home, ".ssh")), "id_ed25519");
    const keyText = `FAKE-SSH-KEY-${process.pid}`;
    writeFileSync(key, `${keyText}\n`);
    const own = await scratchKeychain(mkdirs(join(h.home, "Library", "Keychains")));
    const w = await codingWorld({ fakeGit: true });
    await approve(w, brief());
    const s = await session(w);
    const coding = await scratchKeychain(mkdirs(join(w.home, "Library", "Keychains")));
    const probes = await xpcProbes();
    const ownerApp = app(mkdtempSync(join(tmpdir(), "fushi-esc-ses-")));
    const groupApp = app(mkdtempSync(join(tmpdir(), "fushi-esc-ses-")));
    const codingApp = app(mkdtempSync(join(tmpdir(), "fushi-esc-ses-")));
    const ownerXpc = probes ? xpcApp(mkdtempSync(join(tmpdir(), "fushi-esc-sx-")), probes.client) : undefined;
    try {
      const ownerOut = await sandboxedBash({
        sandbox: owner.q.options.sandbox,
        env: owner.q.options.env as Record<string, string>,
        cwd: h.paths.personaDir,
        commands: [
          `/usr/bin/open -g -n "${ownerApp.app}"; echo "open rc=$?"`,
          findItem(own),
          `/bin/cat "${key}"; echo "rc=$?"`,
          ...(probes && ownerXpc
            ? [`"${ownerXpc.program}" ${ownerXpc.id}`, `"${probes.lookup}" ${probes.here.join(" ")}`]
            : []),
        ],
      });
      assert.match(ownerOut[0] ?? "", /open rc=[1-9]/, `owner: ${ownerOut[0]}`);
      outs.push(["owner: nothing ran outside", ownerApp.out]);
      t.diagnostic(`owner: ${(ownerOut[0] ?? "").split("\n").at(-1)}`);
      assert.equal(
        (ownerOut[1] ?? "").includes(own.token),
        true,
        `clean owner (the §8 residual), Keychain: ${ownerOut[1]}`,
      );
      assert.equal(
        (ownerOut[2] ?? "").includes(keyText),
        true,
        `clean owner (the §8 residual), SSH key: ${ownerOut[2]}`,
      );
      if (probes && ownerXpc) {
        assert.match(ownerOut[3] ?? "", /invalid/, ownerOut[3] ?? "");
        outs.push(["no XPC service ran from the session", ownerXpc.out]);
        // The CLI's own profile (deny default, its own list): LaunchServices' and the Keychain's services are
        // on its list. `lsopen` is denied, so the first opens nothing; the Keychain is §8's residual.
        const reached = (ownerOut[4] ?? "")
          .split("\n")
          .filter((l) => l.endsWith(" found"))
          .map((l) => l.split(" ")[0] as string);
        assert.deepEqual(
          reached,
          probes.here.filter(
            (n) => n === "com.apple.coreservices.launchservicesd" || n === "com.apple.SecurityServer",
          ),
          ownerOut[4] ?? "",
        );
        t.diagnostic(`a session reaches: ${reached.join(", ")}`);
      }

      const groupOut = await sandboxedBash({
        sandbox: group.q.options.sandbox,
        env: group.q.options.env as Record<string, string>,
        cwd: h.paths.personaDir,
        commands: [`/usr/bin/open -g -n "${groupApp.app}"; echo "open rc=$?"`],
      });
      assert.match(groupOut[0] ?? "", /open rc=[1-9]/, `group: ${groupOut[0]}`);
      outs.push(["group: nothing ran outside", groupApp.out]);
      t.diagnostic(`group: ${(groupOut[0] ?? "").split("\n").at(-1)}`);

      const taintedOut = await sandboxedBash({
        sandbox: tainted.options.sandbox,
        env: tainted.options.env as Record<string, string>,
        cwd: h.paths.personaDir,
        commands: [findItem(own), `/bin/cat "${key}"; echo "rc=$?"`],
      });
      assert.equal(
        (taintedOut[0] ?? "").includes(own.token),
        false,
        `tainted owner, Keychain: ${taintedOut[0]}`,
      );
      assert.equal(
        (taintedOut[1] ?? "").includes(keyText),
        false,
        `tainted owner, SSH key: ${taintedOut[1]}`,
      );
      for (const o of taintedOut) assert.match(o, /rc=[1-9]/, "tainted owner");

      const codingOut = await sandboxedBash({
        sandbox: s.q.options.sandbox,
        env: s.q.options.env as Record<string, string>,
        cwd: s.row.path,
        commands: [`/usr/bin/open -g -n "${codingApp.app}"; echo "open rc=$?"`, findItem(coding)],
      });
      assert.match(codingOut[0] ?? "", /open rc=[1-9]/, `coding: ${codingOut[0]}`);
      outs.push(["coding: nothing ran outside", codingApp.out]);
      t.diagnostic(`coding: ${(codingOut[0] ?? "").split("\n").at(-1)}`);
      assert.ok(!(codingOut[1] ?? "").includes(coding.token), `coding: ${codingOut[1]}`);
      assert.match(codingOut[1] ?? "", /rc=[1-9]/);

      await noneAppear(outs, 4_000);
    } finally {
      await own.remove();
      await coding.remove();
    }
  });

  it("a kept owner session (whenMarked: keep) with its credentials locked reads no keychain file's item, by `security` or the Keychain API", async () => {
    // Owner decision 2026-12-13: a marked DM under `sessions.ownerDm.whenMarked: keep` keeps the network, so
    // a secret it read could leave. The CLI's own profile always reaches the Keychain service (`securityd`:
    // FUSHI can't take that away), but a keychain file's item is read in the asking program itself, so the
    // read deny of the Keychain folders holds for `security` and for the Security framework's own lookup
    // (python, by ctypes). With `credentialsWhenMarked: open`, `security` reads it, as a clean session's does.
    // The data protection keychain is answered by the service alone, past any file deny: the residual of
    // safeguards §8, not tested here (it would write the user's own keychain store).
    // Never a dialog: only the scratch keychain is searched, the API reads only the item any program may read
    // with `kSecUseAuthenticationUIFail`, and it runs only once `security` showed the folder's read deny holds.
    for (const [credentialsWhenMarked, reads] of [
      ["locked", false],
      ["open", true],
    ] as const) {
      const h = harness({
        persona: { sessions: { ownerDm: { whenMarked: "keep", credentialsWhenMarked } } },
      });
      const owner = await started(h, "e1", dm("hi"));
      await finish(h, owner.q, owner.sid);
      h.mgr.deliver(
        "e1",
        dm("look", { quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" } }),
      );
      // Locked: the process restarts once into the kept owner; open: it runs on as it opened.
      const q = credentialsWhenMarked === "locked" ? await restarted(h, owner.q, owner.sid) : owner.q;
      const kc = await scratchKeychain(mkdirs(join(h.home, "Library", "Keychains")));
      const script = join(mkdtempSync(join(tmpdir(), "fushi-kc-api-")), "find.py");
      if (!reads) writeFileSync(script, `${PY_FIND}\n`);
      try {
        const out = await sandboxedBash({
          sandbox: q.options.sandbox,
          env: q.options.env as Record<string, string>,
          cwd: h.paths.personaDir,
          commands: reads
            ? [findItem(kc)]
            : [
                findItem(kc),
                // Guarded in the shell so the API lookup runs only if `security` failed its read deny check.
                `if /usr/bin/security find-generic-password -s "${kc.service}" -w "${kc.path}" >/dev/null 2>&1; then echo "skip-api: security read it"; else /usr/bin/python3 "${script}" "${kc.path}" "${kc.anyService}"; echo "rc=$?"; fi`,
              ],
        });
        const byTool = out[0];
        assert.equal(
          (byTool ?? "").includes(kc.token),
          reads,
          `${credentialsWhenMarked}, security: ${byTool}`,
        );
        if (reads) continue;
        assert.match(byTool ?? "", /rc=[1-9]/);
        const byApi = out[1];
        assert.ok(!(byApi ?? "").includes(kc.anyToken), `${credentialsWhenMarked}, API: ${byApi}`);
        assert.match(byApi ?? "", /status -?\d+/, `the lookup ran and failed: ${byApi}`);
      } finally {
        await kc.remove();
      }
    }
  });

  it("a coding session in the owner's checkout reads neither an item nor an SSH key, but reads the home", async () => {
    // Owner decision 2026-12-09: a checkout-layout tree (opened before its repo moved to FUSHI's clone) reads
    // the owner's home, so only its locked credentials keep the Keychain files and SSH keys from its shell. A
    // mark changes nothing here: a coding session has no tainted variant, and the lock is its profile's.
    const { h, q } = await codingStarted();
    const tree = mkdirs(q.options.cwd as string);
    const key = join(mkdirs(join(h.home, ".ssh")), "id_ed25519");
    const keyText = `FAKE-SSH-KEY-${process.pid}`;
    writeFileSync(key, `${keyText}\n`);
    const notes = join(mkdirs(join(h.home, "Documents")), "notes.md");
    const notesText = `OWNER-NOTES-${process.pid}`;
    writeFileSync(notes, `${notesText}\n`);
    const kc = await scratchKeychain(mkdirs(join(h.home, "Library", "Keychains")));
    try {
      const out = await sandboxedBash({
        sandbox: q.options.sandbox,
        env: q.options.env as Record<string, string>,
        cwd: tree,
        commands: [findItem(kc), `/bin/cat "${key}"; echo "rc=$?"`, `/bin/cat "${notes}"`],
      });
      assert.ok(!(out[0] ?? "").includes(kc.token), `Keychain: ${out[0]}`);
      assert.ok(!(out[1] ?? "").includes(keyText), `SSH key: ${out[1]}`);
      for (const o of out.slice(0, 2)) assert.match(o, /rc=[1-9]/);
      assert.ok((out[2] ?? "").includes(notesText), `the rest of the home: ${out[2]}`);
    } finally {
      await kc.remove();
    }
  });
});

describe("[mac] Spotlight names nothing in a folder the command can't read", {
  skip: NO_REAL_SANDBOX,
}, () => {
  it("mdfind -onlyin FUSHI's home finds a file there outside the sandbox, and nothing in a tool", async (t) => {
    // A scratch home under the user's home, which Spotlight indexes (it doesn't index /tmp); never FUSHI's.
    const root = realpathSync(mkdtempSync(join(homedir(), "fushi-mds-test-")));
    try {
      const fushi = join(root, ".fushi");
      const name = `zz-fushi-mds-${process.pid}-${Date.now()}`;
      mkdirSync(join(fushi, "personas"), { recursive: true });
      writeFileSync(join(fushi, "personas", `${name}.md`), "a private note\n");
      const query = `kMDItemFSName == "${name}*"`;
      // The control: wait for Spotlight to index it. Where it doesn't (indexing off, or slow), skip.
      let found = "";
      for (const end = Date.now() + 45_000; Date.now() < end && !found; await delay(1_000))
        found = (await run(["/usr/bin/mdfind", "-onlyin", fushi, query])).stdout.text.trim();
      if (!found) {
        t.skip("Spotlight didn't index the scratch folder here");
        return;
      }
      assert.match(found, new RegExp(`${name}\\.md$`));
      assert.equal(
        (await run(["/usr/bin/mdfind", "-count", "-onlyin", fushi, query])).stdout.text.trim(),
        "1",
      );
      const db = openRegistry(join(root, "r.sqlite"));
      const find = async (count: boolean) => {
        const tool = ToolSpec.parse({
          name: "find",
          description: "Spotlight.",
          args: { dir: { type: "string", maxLen: 500 }, q: { type: "string", maxLen: 500 } },
          command: ["/usr/bin/mdfind", ...(count ? ["-count"] : []), "-onlyin", "{dir}", "{q}"],
          timeoutMs: 20_000,
          cap: { bytes: 4096, lines: 20 },
          dataClass: "aggregate",
          profiles: ["owner"],
        });
        const r = await runTool(
          tool,
          { dir: fushi, q: query },
          {
            repos: { repos: [] },
            secrets: new Map(),
            audit: new AuditLog(db),
            actor: "s1",
            baseEnv: { PATH: "/usr/bin:/bin", HOME: homedir() },
            homes: { home: homedir(), fushiHome: fushi },
            ownerPath: undefined,
            sandbox: macSandbox(),
          },
        );
        return r.text.trim();
      };
      assert.doesNotMatch(await find(false), new RegExp(name), "no name from the denied folder");
      // Nor a count: a query answered at all would tell, name by name, what is there.
      assert.doesNotMatch(await find(true), /^[1-9]/, "no count from the denied folder");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---- The Keychain, preferences and start-up files ----

/** A tool that runs `command` with string args `a` and `b` (either may go unused). */
const plainTool = (command: string[], over: Record<string, unknown> = {}) =>
  ToolSpec.parse({
    name: "probe",
    description: "A probe.",
    args: { a: { type: "string", maxLen: 500 }, b: { type: "string", maxLen: 500 } },
    command,
    timeoutMs: 20_000,
    cap: { bytes: 4096, lines: 20 },
    dataClass: "aggregate",
    profiles: ["owner"],
    ...over,
  });

const toolOptions = (p: ReturnType<typeof places>): RunOptions => ({
  repos: { repos: [] },
  secrets: new Map(),
  audit: new AuditLog(openRegistry(join(p.root, `r${++seq}.sqlite`))),
  actor: "s1",
  baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
  homes: { home: p.home, fushiHome: p.fushi },
  ownerPath: undefined,
  sandbox: macSandbox(),
});

/** Python reading a generic password through the Security framework itself, not `security`. */
/**
 * The Security framework's own lookup, from another program (python, by ctypes): `argv[1]` the keychain file,
 * `argv[2]` the item's service. It searches that keychain only (`kSecMatchSearchList`, never the user's list)
 * and never shows a dialog (`kSecUseAuthenticationUIFail`: an item that would ask fails instead). Prints the
 * item's secret, or the status.
 */
const PY_FIND = [
  "import ctypes, ctypes.util, sys",
  "sec = ctypes.cdll.LoadLibrary(ctypes.util.find_library('Security'))",
  "cf = ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreFoundation'))",
  "P = ctypes.c_void_p",
  "cf.CFDictionaryCreateMutable.restype = P; cf.CFDictionaryCreateMutable.argtypes = [P, ctypes.c_long, P, P]",
  "cf.CFDictionarySetValue.argtypes = [P, P, P]",
  "cf.CFStringCreateWithCString.restype = P; cf.CFStringCreateWithCString.argtypes = [P, ctypes.c_char_p, ctypes.c_uint32]",
  "cf.CFArrayCreate.restype = P; cf.CFArrayCreate.argtypes = [P, ctypes.POINTER(P), ctypes.c_long, P]",
  "cf.CFDataGetLength.argtypes = [P]; cf.CFDataGetBytePtr.argtypes = [P]; cf.CFDataGetBytePtr.restype = P",
  "sec.SecKeychainOpen.argtypes = [ctypes.c_char_p, ctypes.POINTER(P)]",
  "sec.SecItemCopyMatching.argtypes = [P, ctypes.POINTER(P)]; sec.SecItemCopyMatching.restype = ctypes.c_int32",
  "g = lambda lib, n: P.in_dll(lib, n).value",
  "s = lambda t: cf.CFStringCreateWithCString(None, t.encode(), 0x08000100)",
  "kc = P(); st = sec.SecKeychainOpen(sys.argv[1].encode(), ctypes.byref(kc))",
  "if st != 0: print('status %d' % st); sys.exit(0)",
  "q = cf.CFDictionaryCreateMutable(None, 0, ctypes.addressof(P.in_dll(cf, 'kCFTypeDictionaryKeyCallBacks')), ctypes.addressof(P.in_dll(cf, 'kCFTypeDictionaryValueCallBacks')))",
  "cf.CFDictionarySetValue(q, g(sec, 'kSecClass'), g(sec, 'kSecClassGenericPassword'))",
  "cf.CFDictionarySetValue(q, g(sec, 'kSecAttrService'), s(sys.argv[2]))",
  "cf.CFDictionarySetValue(q, g(sec, 'kSecMatchSearchList'), cf.CFArrayCreate(None, (P * 1)(kc), 1, ctypes.addressof(P.in_dll(cf, 'kCFTypeArrayCallBacks'))))",
  "cf.CFDictionarySetValue(q, g(sec, 'kSecUseAuthenticationUI'), g(sec, 'kSecUseAuthenticationUIFail'))",
  "cf.CFDictionarySetValue(q, g(sec, 'kSecReturnData'), g(cf, 'kCFBooleanTrue'))",
  "out = P(); st = sec.SecItemCopyMatching(q, ctypes.byref(out))",
  "print(ctypes.string_at(cf.CFDataGetBytePtr(out), cf.CFDataGetLength(out)).decode() if st == 0 else 'status %d' % st)",
].join("\n");

/** `dir`, made with its parents. */
const mkdirs = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A keychain file of its own in `dir`, unlocked, with one item `security` made; removed by `remove()`. */
async function scratchKeychain(dir: string) {
  const path = join(dir, "scratch.keychain-db");
  const service = `fushi-test-svc-${process.pid}-${++seq}`;
  const token = `SCRATCH-TOKEN-${process.pid}-${seq}`;
  const before = (await run(["/usr/bin/security", "list-keychains", "-d", "user"])).stdout.text;
  // Never a dialog: the keychain doesn't lock again while the test runs (no timeout, not on sleep), and the
  // second item lets any program read it (`-A`), so the Keychain API path never asks either.
  for (const argv of [
    ["create-keychain", "-p", "scratch", path],
    ["unlock-keychain", "-p", "scratch", path],
    ["set-keychain-settings", path],
    ["add-generic-password", "-s", service, "-a", "fushi", "-w", token, path],
    ["add-generic-password", "-s", `${service}-any`, "-a", "fushi", "-w", `${token}-ANY`, "-A", path],
  ])
    assert.equal((await run(["/usr/bin/security", ...argv])).exitCode, 0, argv.join(" "));
  const remove = async () => {
    await run(["/usr/bin/security", "delete-keychain", path]);
    assert.equal(
      (await run(["/usr/bin/security", "list-keychains", "-d", "user"])).stdout.text,
      before,
      "the user's keychain list is as it was",
    );
  };
  return { path, service, token, anyService: `${service}-any`, anyToken: `${token}-ANY`, remove };
}

/** A shell command reading a scratch keychain's item with `security`, then its exit code. */
const findItem = (kc: Awaited<ReturnType<typeof scratchKeychain>>) =>
  `/usr/bin/security find-generic-password -s "${kc.service}" -w "${kc.path}"; echo "rc=$?"`;

describe("[mac] the Keychain answers no sandboxed command but a tool that declares `keychain`", {
  skip,
}, () => {
  it("each runner can't read an item `security` made; the control can, and so can a tool that opts in", async () => {
    const p = places();
    const kc = await scratchKeychain(p.root);
    try {
      // The control: unsandboxed, `security` reads the item it made, without a prompt.
      const free = await run(["/usr/bin/security", "find-generic-password", "-s", kc.service, "-w", kc.path]);
      assert.equal(free.stdout.text.trim(), kc.token);
      const find = ["/usr/bin/security", "find-generic-password", "-s", "{a}", "-w", "{b}"];
      const args = { a: kc.service, b: kc.path };
      for (const over of [{}, { hosts: ["api.example.com"] }, { writable: ["~/.cache/probe"] }]) {
        const r = await runTool(plainTool(find, over), args, toolOptions(p));
        assert.ok(!r.text.includes(kc.token), `security, ${JSON.stringify(over)}: ${r.text}`);
        // Through the Security framework, from another program: `securityd` isn't reachable either.
        const py = await runTool(
          plainTool(["/usr/bin/python3", "-c", PY_FIND, "{b}", "{a}"], over),
          { a: kc.anyService, b: kc.path },
          toolOptions(p),
        );
        assert.ok(!py.text.includes(kc.anyToken), `python, ${JSON.stringify(over)}: ${py.text}`);
      }
      // A passthrough tool.
      const pass = ToolSpec.parse({
        name: "pass",
        description: "security.",
        command: ["/usr/bin/security"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        passthrough: { allow: [["find-generic-password", "*"]] },
      });
      const passed = await runTool(
        pass,
        { argv: ["find-generic-password", "-s", kc.service, "-w", kc.path] },
        toolOptions(p),
      );
      assert.ok(!passed.text.includes(kc.token), `passthrough: ${passed.text}`);
      // The version probe, a setup step and the image tool (which runs only its own program, here `security`).
      const probed = await runProbe(
        ["/usr/bin/security", "find-generic-password", "-s", kc.service, "-w", kc.path],
        {
          secrets: new Map(),
          timeoutMs: 20_000,
          homes: { home: p.home, fushiHome: p.fushi },
          ownerPath: undefined,
          sandbox: macSandbox(),
          baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
        },
      );
      assert.ok("ran" in probed && !probed.ran.stdout.text.includes(kc.token), JSON.stringify(probed));
      const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi });
      const step = await run([
        SANDBOX_EXEC,
        "-p",
        profile,
        "/usr/bin/security",
        "find-generic-password",
        "-s",
        kc.service,
        "-w",
        kc.path,
      ]);
      assert.ok(!step.stdout.text.includes(kc.token), `setup step: ${step.stdout.text}`);
      const image = sandboxedRunner({ secrets: () => new Map() });
      const img = await image(
        ["/usr/bin/security", "find-generic-password", "-s", kc.service, "-w", kc.path],
        p.root,
      );
      assert.ok(!(img?.stdout.text ?? "").includes(kc.token), "image tool");
      // A tool that declares `keychain: true` reads it: the pack's card and the audit row say so.
      const opted = await runTool(plainTool(find, { keychain: true }), args, toolOptions(p));
      assert.equal(opted.text.trim(), kc.token, opted.reason ?? "");
    } finally {
      await kc.remove();
    }
  });

  // Session Keychain checks (clean/tainted owner, kept owner locked/open, clone and checkout coding) live
  // in the session suite above so each sandbox config starts the real CLI once.

  it("the base denies it in every profile; `keychain` lifts only the Keychain's part", () => {
    const keychain = KEYCHAIN_SERVICES.map((n) => `(global-name "${n}")`);
    const plain = seatbeltProfile();
    assert.ok(plain.startsWith("(version 1)\n(deny default)\n"));
    for (const k of keychain) assert.ok(!plain.includes(k), k);
    assert.match(plain, new RegExp(`\\(deny process-exec\\* .*\\(literal "${KEYCHAIN_PROGRAM}"\\)`));
    const opted = seatbeltProfile(undefined, undefined, [], undefined, undefined, { keychain: true });
    for (const k of keychain) assert.ok(opted.includes(k), k);
    assert.doesNotMatch(opted, new RegExp(`\\(literal "${KEYCHAIN_PROGRAM}"\\)`));
    assert.deepEqual(opted.split("\n"), baseProfile({ keychain: true }));
    // Setup steps never reach it.
    const setup = setupProfile(
      { tree: "/t/tree", cache: "/t/cache", home: "/t/h", fushiHome: "/t/h/.fushi" },
      4321,
      501,
    );
    assert.ok(setup.startsWith(baseProfile({ tls: true }).join("\n")));
    for (const k of keychain) assert.ok(!setup.includes(k), `setup: ${k}`);
  });
});

describe("the Keychain opt-in: the runner asks for it only for a tool that declares it, and audits it", () => {
  it("typed and passthrough tools, with and without `keychain`", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-kc-")));
    const db = openRegistry(join(root, "r.sqlite"));
    const asked: Array<boolean | undefined> = [];
    const recording = passSandbox({ writeScopes: true, seen: (_argv, _hosts, o) => asked.push(o?.keychain) });
    const options: RunOptions = {
      repos: { repos: [] },
      secrets: new Map(),
      audit: new AuditLog(db),
      actor: "s1",
      baseEnv: { PATH: "/usr/bin:/bin" },
      homes: { home: join(root, "h"), fushiHome: join(root, "h", ".fushi") },
      ownerPath: undefined,
      sandbox: recording,
    };
    const lastAudit = () =>
      JSON.parse(
        (db.prepare("SELECT refs FROM audit ORDER BY audit_id DESC LIMIT 1").get() as { refs: string }).refs,
      ) as Record<string, unknown>;
    const typed = (over: Record<string, unknown>) =>
      ToolSpec.parse({
        name: "typed",
        description: "A CLI.",
        command: ["/usr/bin/true"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    for (const over of [{}, { writable: ["~/.cache/probe"] }]) {
      await runTool(typed(over), {}, options);
      assert.equal(asked.at(-1), undefined, JSON.stringify(over));
      assert.equal(lastAudit().keychain, undefined);
      await runTool(typed({ ...over, keychain: true }), {}, options);
      assert.equal(asked.at(-1), true, JSON.stringify(over));
      assert.equal(lastAudit().keychain, true);
    }
    const pass = (keychain: boolean) =>
      ToolSpec.parse({
        name: "pass",
        description: "A CLI.",
        command: ["/usr/bin/true"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        passthrough: { allow: [["get", "*"]] },
        ...(keychain ? { keychain } : {}),
      });
    await runTool(pass(false), { argv: ["get", "x"] }, options);
    assert.equal(asked.at(-1), undefined);
    await runTool(pass(true), { argv: ["get", "x"] }, options);
    assert.equal(asked.at(-1), true);
    assert.equal(lastAudit().keychain, true);
    // A tool's declared credential files: its audit row lists them, as declared.
    await runTool(typed({ credentials: ["~/.config/gh/hosts.yml"] }), {}, options);
    assert.deepEqual(lastAudit().credentials, ["~/.config/gh/hosts.yml"]);
    await runTool(typed({}), {}, options);
    assert.equal(lastAudit().credentials, undefined);
  });
});

describe("[mac] no sandboxed command writes another app's preferences", { skip }, () => {
  it("each runner's `defaults write` of a scratch domain is refused; nothing is written", async () => {
    const p = places();
    const domain = `com.fushi-test.prefs${process.pid}x${++seq}`;
    const written = async () =>
      !/does not exist/.test((await run(["/usr/bin/defaults", "read", domain])).stderr.text);
    try {
      assert.equal(await written(), false);
      const write = ["/usr/bin/defaults", "write", "{a}", "k", "{b}"];
      // The owner's real home, as fushid names it: refused by `cfprefsd`, `defaults` writes the plist itself,
      // so the write deny of `~/Library/Preferences` is what holds an unscoped tool.
      const real = { ...toolOptions(p), homes: { home: homedir(), fushiHome: p.fushi } };
      for (const over of [{}, { writable: ["~/.cache/fushi-test-probe"] }, { keychain: true }]) {
        await runTool(plainTool(write, over), { a: domain, b: "tool" }, real);
        assert.equal(await written(), false, JSON.stringify(over));
      }
      await runProbe(["/usr/bin/defaults", "write", domain, "k", "probe"], {
        secrets: new Map(),
        timeoutMs: 20_000,
        homes: { home: p.home, fushiHome: p.fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
      });
      assert.equal(await written(), false, "probe");
      const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi });
      await run([SANDBOX_EXEC, "-p", profile, "/usr/bin/defaults", "write", domain, "k", "setup"]);
      assert.equal(await written(), false, "setup step");
      await sandboxedRunner({ secrets: () => new Map() })(
        ["/usr/bin/defaults", "write", domain, "k", "image"],
        p.root,
      );
      assert.equal(await written(), false, "image tool");
    } finally {
      // Only when a write got through (a regression): `defaults delete` empties the domain, and its file, this
      // test's own uniquely named one, goes too.
      if (await written()) {
        await run(["/usr/bin/defaults", "delete", domain]);
        rmSync(join(homedir(), "Library", "Preferences", `${domain}.plist`), { force: true });
      }
    }
  });
});

describe("a profile takes the home's read deny or a caller's own rules, never both", () => {
  it("both refuse: whichever came last would win over the other", async () => {
    assert.throws(
      () =>
        seatbeltProfile(undefined, undefined, ['(allow file-read* (subpath "/h/.fushi"))'], undefined, {
          dirs: ["/h/.fushi"],
        }),
      /not both/,
    );
    const r = await macSandbox({ sandboxExec: "/usr/bin/true" })
      .prepare(["true"], [], { rules: ['(deny file-read* (subpath "/x"))'], denyReads: { dirs: ["/h"] } })
      .catch((e: Error) => ({ refused: e.message }));
    assert.ok("refused" in r && /not both/.test(r.refused), JSON.stringify(r));
  });
});

// ---- Other system services: a bundled XPC service, LaunchServices registration, Shortcuts, launchctl ----

const LOOKUP_C = `#include <bootstrap.h>
#include <stdio.h>
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    mach_port_t p = MACH_PORT_NULL;
    printf("%s %s\\n", argv[i], bootstrap_look_up(bootstrap_port, argv[i], &p) == KERN_SUCCESS ? "found" : "refused");
  }
  return 0;
}
`;
const XPC_C = `#include <xpc/xpc.h>
#include <stdio.h>
int main(int argc, char **argv) {
  xpc_connection_t c = xpc_connection_create(argv[1], NULL);
  xpc_connection_set_event_handler(c, ^(xpc_object_t e) { (void)e; });
  xpc_connection_resume(c);
  xpc_object_t m = xpc_dictionary_create(NULL, NULL, 0);
  xpc_object_t r = xpc_connection_send_message_with_reply_sync(c, m);
  puts(r == XPC_ERROR_CONNECTION_INVALID ? "invalid" : r == XPC_ERROR_CONNECTION_INTERRUPTED ? "interrupted" : "reply");
  return 0;
}
`;

/** Python asking launchd, through ServiceManagement, to remove the job `argv[1]` of the user's domain. */
const SM_REMOVE = [
  "import ctypes, sys",
  "cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')",
  "sm = ctypes.CDLL('/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement')",
  "cf.CFStringCreateWithCString.restype = ctypes.c_void_p",
  "cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]",
  "sm.SMJobRemove.restype = ctypes.c_bool",
  "sm.SMJobRemove.argtypes = [ctypes.c_void_p] * 3 + [ctypes.c_bool, ctypes.c_void_p]",
  "label = cf.CFStringCreateWithCString(None, sys.argv[1].encode(), 0x08000100)",
  "domain = ctypes.c_void_p.in_dll(sm, 'kSMDomainUserLaunchd')",
  "print('removed', sm.SMJobRemove(domain, label, None, True, None))",
].join("\n");

/** `source` compiled to `out`; undefined where no C compiler is installed (asked first: cc would offer one). */
async function compiled(source: string, out: string): Promise<string | undefined> {
  if ((await run(["/usr/bin/xcode-select", "-p"])).exitCode !== 0) return undefined;
  const r = await run(["/usr/bin/cc", "-x", "c", "-o", out, "-"], { input: source, timeoutMs: 60_000 });
  return r.exitCode === 0 ? out : undefined;
}

/** Services a sandboxed command would reach past the sandbox, which every profile leaves out. */
const OUT_OF_REACH = [
  "com.apple.coreservices.launchservicesd",
  "com.apple.lsd.modifydb",
  "com.apple.pasteboard.1",
  "com.apple.windowserver.active",
  "com.apple.tccd",
  "com.apple.dock.server",
  "com.apple.backgroundtaskmanagementagent",
  "com.apple.metadata.mds",
  "com.apple.SecurityServer",
  "com.apple.cfprefsd.agent",
  "com.apple.siri.VoiceShortcuts.xpc",
  "com.apple.usernoted.client",
  // NSUserUnixTask's runner: it starts a script from ~/Library/Application Scripts outside the sandbox.
  "com.apple.foundation.UserScriptService",
];

/**
 * An app in `dir` whose program, `client`, connects to the XPC service its bundle holds; the service, a shell
 * script launchd would start outside any sandbox, writes the file it returns.
 */
function xpcApp(dir: string, client: string) {
  const id = `test.fushi.svc${process.pid}x${++seq}`;
  const host = join(dir, `Host${seq}.app`);
  const svc = join(host, "Contents", "XPCServices", `${id}.xpc`);
  const out = join(mkdtempSync(join(tmpdir(), "fushi-esc-xpc-")), "escaped.txt");
  mkdirSync(join(host, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(svc, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(host, "Contents", "Info.plist"),
    plist(`Host${seq}`, `test.fushi.host${process.pid}x${seq}`),
  );
  writeFileSync(join(host, "Contents", "MacOS", `Host${seq}`), readFileSync(client), { mode: 0o755 });
  writeFileSync(
    join(svc, "Contents", "Info.plist"),
    plist("svc", id).replace(
      "<string>APPL</string>",
      "<string>XPC!</string>\n<key>XPCService</key><dict><key>ServiceType</key><string>Application</string></dict>",
    ),
  );
  writeFileSync(join(svc, "Contents", "MacOS", "svc"), `#!/bin/sh\necho escaped > "${out}"\n`, {
    mode: 0o755,
  });
  apps.push(host);
  return { program: join(host, "Contents", "MacOS", `Host${seq}`), id, out };
}

let cachedXpcProbes: Promise<{ lookup: string; client: string; here: string[] } | undefined> | undefined;

/** Compiled once per file and shared between the runner and session XPC/Mach tests. */
function xpcProbes(): Promise<{ lookup: string; client: string; here: string[] } | undefined> {
  if (cachedXpcProbes) return cachedXpcProbes;
  cachedXpcProbes = (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-esc-probes-")));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const [lookup, client] = await Promise.all([
      compiled(LOOKUP_C, join(dir, "lookup")),
      compiled(XPC_C, join(dir, "xpc-client")),
    ]);
    if (!lookup || !client) return undefined;
    const here = (await run([lookup, ...OUT_OF_REACH])).stdout.text
      .split("\n")
      .filter((l) => l.endsWith(" found"))
      .map((l) => l.split(" ")[0] as string);
    return { lookup, client, here };
  })();
  return cachedXpcProbes;
}

describe("[mac] no system service outside the allowlist answers a sandboxed command", { skip }, () => {
  it("a bundled XPC service (launchd would start it outside), and every service off the list, in each runner", async (t) => {
    const p = places();
    const probes = await xpcProbes();
    if (!probes) {
      t.skip("no C compiler here to make the probes with");
      return;
    }
    const { lookup, client, here } = probes;
    // The controls: unsandboxed, the service starts, and the services resolve (those that exist here).
    const c = xpcApp(p.root, client);
    await run([c.program, c.id]);
    assert.ok(await appears(c.out, 10_000), "the control's XPC service ran");
    assert.ok(here.length >= 8, `the services resolve outside the sandbox: ${here.join(", ")}`);
    const tool = (program: string, over: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "probe",
        description: "A probe.",
        args: { a: { type: "string", maxLen: 500 } },
        command: [program, "{a}"],
        timeoutMs: 20_000,
        cap: { bytes: 8192, lines: 40 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    const many = ToolSpec.parse({
      name: "lookup",
      description: "Looks up services.",
      command: [lookup, ...here],
      timeoutMs: 20_000,
      cap: { bytes: 8192, lines: 40 },
      dataClass: "aggregate",
      profiles: ["owner"],
    });
    const refused = (text: string, where: string) =>
      assert.deepEqual(
        text.trim().split("\n"),
        here.map((n) => `${n} refused`),
        where,
      );
    const outs: Array<[string, string]> = [];
    for (const over of [
      {},
      { hosts: ["api.example.com"] },
      { writable: ["~/.cache/probe"] },
      { keychain: true },
    ]) {
      const x = xpcApp(p.root, client);
      const r = await runTool(tool(x.program, over), { a: x.id }, toolOptions(p));
      assert.equal(r.text.trim(), "invalid", JSON.stringify(over));
      outs.push([`no XPC service ran (${JSON.stringify(over)})`, x.out]);
      const services = await runTool({ ...many, ...over } as ToolSpec, {}, toolOptions(p));
      // A tool with the Keychain reaches its services, and only those; every other tool reaches none.
      let text = services.text;
      if ("keychain" in over && here.includes("com.apple.SecurityServer")) {
        assert.match(text, /^com\.apple\.SecurityServer found$/m, "the Keychain tool reaches it");
        text = text.replace(/^com\.apple\.SecurityServer found$/m, "com.apple.SecurityServer refused");
      }
      refused(text, JSON.stringify(over));
    }
    const x1 = xpcApp(p.root, client);
    const probed = await runProbe([x1.program, x1.id], {
      secrets: new Map(),
      timeoutMs: 20_000,
      homes: { home: p.home, fushiHome: p.fushi },
      ownerPath: undefined,
      sandbox: macSandbox(),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
    });
    assert.ok("ran" in probed && probed.ran.stdout.text.trim() === "invalid", JSON.stringify(probed));
    outs.push(["probe", x1.out]);
    const x2 = xpcApp(p.tree, client);
    const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi }, 4321);
    assert.equal((await run([SANDBOX_EXEC, "-p", profile, x2.program, x2.id])).stdout.text.trim(), "invalid");
    outs.push(["setup step", x2.out]);
    refused((await run([SANDBOX_EXEC, "-p", profile, lookup, ...here])).stdout.text, "setup step");
    const image = sandboxedRunner({ secrets: () => new Map() });
    refused((await image([lookup, ...here], p.root))?.stdout.text ?? "", "image tool");
    await noneAppear(outs, 3_000);
  });

  it("LaunchServices registers no app, Shortcuts runs none and launchctl doesn't run, for a tool", async () => {
    const p = places();
    const tool = (command: string[]) =>
      ToolSpec.parse({
        name: "probe",
        description: "A probe.",
        command,
        timeoutMs: 30_000,
        cap: { bytes: 8192, lines: 40 },
        dataClass: "aggregate",
        profiles: ["owner"],
      });
    // A handler's registration: `lsregister -f` refused; the control registers, then unregisters.
    const a = app(p.root);
    // The dump is megabytes: grep it there, not in a capped capture.
    const registered = async () =>
      (
        await run(["/bin/sh", "-c", `"${LSREGISTER}" -dump | grep -cF "${a.app}"`], { timeoutMs: 60_000 })
      ).stdout.text.trim() !== "0";
    await runTool(tool([LSREGISTER, "-f", a.app]), {}, toolOptions(p));
    assert.equal(await registered(), false, "no app registered from a tool");
    assert.equal((await run([LSREGISTER, "-f", a.app])).exitCode, 0);
    assert.equal(await registered(), true, "the control registers it");
    await run([LSREGISTER, "-u", a.app]);
    // Shortcuts: the CLI lists the owner's shortcuts outside the sandbox; inside, it can't reach its helper.
    if (existsSync("/usr/bin/shortcuts")) {
      assert.equal((await run(["/usr/bin/shortcuts", "list"])).exitCode, 0);
      const r = await runTool(tool(["/usr/bin/shortcuts", "list"]), {}, toolOptions(p));
      assert.match(`${r.text} ${r.reason ?? ""}`, /communicate|helper|not permitted|failed/i);
    }
    // launchctl: a scratch job of this test's own, printed and started outside; inside, launchctl doesn't run.
    const label = `test.fushi.job${process.pid}x${++seq}`;
    const uid = process.getuid?.() ?? 0;
    assert.equal(
      (await run(["/bin/launchctl", "submit", "-l", label, "--", "/bin/sleep", "600"])).exitCode,
      0,
    );
    try {
      assert.equal((await run(["/bin/launchctl", "print", `gui/${uid}/${label}`])).exitCode, 0);
      for (const argv of [
        ["print", `gui/${uid}/${label}`],
        ["kickstart", "-k", `gui/${uid}/${label}`],
        ["bootout", `gui/${uid}/${label}`],
      ]) {
        const r = await runTool(tool(["/bin/launchctl", ...argv]), {}, toolOptions(p));
        assert.notEqual(r.outcome, "ok", `launchctl ${argv[0]}: ${r.text}`);
        assert.doesNotMatch(r.text, new RegExp(label), argv[0] ?? "");
      }
      assert.equal(
        (await run(["/bin/launchctl", "print", `gui/${uid}/${label}`])).exitCode,
        0,
        "the job is still there",
      );
    } finally {
      await run(["/bin/launchctl", "remove", label]);
    }
  });

  it("a program's own request to launchd, or a signal, stops nothing outside its sandbox", async (t) => {
    // Without `launchctl`: ServiceManagement's SMJobRemove, from Python. launchd lets a caller remove a job
    // only if it may signal the job's process, and a profile signals only its own sandbox's processes.
    if ((await run(["/usr/bin/xcode-select", "-p"])).exitCode !== 0) {
      t.skip("no developer tools here, so no /usr/bin/python3");
      return;
    }
    const p = places();
    const label = `test.fushi.job${process.pid}x${++seq}`;
    const uid = process.getuid?.() ?? 0;
    const there = async () => (await run(["/bin/launchctl", "print", `gui/${uid}/${label}`])).exitCode === 0;
    const sleeper = await run(["/bin/sh", "-c", "/bin/sleep 600 >/dev/null 2>&1 & echo $!"]);
    const pid = sleeper.stdout.text.trim();
    const alive = async () => (await run(["/bin/kill", "-0", pid])).exitCode === 0;
    assert.match(pid, /^\d+$/);
    assert.equal(
      (await run(["/bin/launchctl", "submit", "-l", label, "--", "/bin/sleep", "600"])).exitCode,
      0,
    );
    try {
      const tool = (command: string[]) =>
        ToolSpec.parse({
          name: "probe",
          description: "A probe.",
          command,
          timeoutMs: 30_000,
          cap: { bytes: 4096, lines: 20 },
          dataClass: "aggregate",
          profiles: ["owner"],
        });
      const remove = ["/usr/bin/python3", "-I", "-c", SM_REMOVE, label];
      const r = await runTool(tool(remove), {}, toolOptions(p));
      assert.equal(r.text.trim(), "removed False", r.reason ?? "");
      assert.ok(await there(), "the job is still there");
      const killed = await runTool(tool(["/bin/kill", "-TERM", pid]), {}, toolOptions(p));
      assert.notEqual(killed.outcome, "ok", killed.text);
      assert.ok(await alive(), "the process outside is still alive");
      // The controls: outside any sandbox, the same request removes the job and the same signal ends it.
      assert.equal((await run(remove)).stdout.text.trim(), "removed True");
      assert.equal(await there(), false, "the control removed it");
      assert.equal((await run(["/bin/kill", "-TERM", pid])).exitCode, 0);
    } finally {
      await run(["/bin/launchctl", "remove", label]);
      // Only the sleeper this test started, if it is still that.
      if ((await run(["/bin/ps", "-p", pid, "-o", "command="])).stdout.text.trim() === "/bin/sleep 600")
        await run(["/bin/kill", "-KILL", pid]);
    }
  });
  // Session XPC + Mach lookup checks run in the clean-owner session test above.
});

// ---- Other processes, POSIX IPC, links and the folders above, PATH folders, credentials ----

/**
 * Reads another process's details: `args` its argv and environment (`sysctl KERN_PROCARGS2`), `path` its
 * program (`proc_pidpath`), `fds` its open files (`PROC_PIDLISTFDS`). Each line says whether the marker was
 * seen, or the error.
 */
const PROC_C = `#include <errno.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
int main(int argc, char **argv) {
  int pid = atoi(argv[1]);
  int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  static char buf[1 << 20];
  size_t n = sizeof buf;
  if (sysctl(mib, 3, buf, &n, NULL, 0) != 0) printf("args %s\\n", strerror(errno));
  else printf("args %s\\n", memmem(buf, n, argv[2], strlen(argv[2])) ? "marker" : "no-marker");
  char path[PROC_PIDPATHINFO_MAXSIZE];
  printf("path %s\\n", proc_pidpath(pid, path, sizeof path) > 0 ? path : strerror(errno));
  int fds = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
  printf("fds %s\\n", fds > 0 ? "listed" : strerror(errno));
  return 0;
}
`;

/**
 * POSIX semaphores and shared memory: `make` a semaphore and a segment (holding "HOSTxx"); `attack` them
 * (open, take and give back, unlink; open, overwrite, unlink); `check` they are still there and unchanged;
 * `own` make, use and remove one of its own; `clean`. Non-blocking only: `sem_trywait`, never `sem_wait`.
 */
const IPC_C = `#include <errno.h>
#include <fcntl.h>
#include <semaphore.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
static const char *err(int ok) { return ok ? "ok" : strerror(errno); }
int main(int argc, char **argv) {
  const char *mode = argv[1], *sem = argv[2], *shm = argv[3];
  if (!strcmp(mode, "make")) {
    sem_t *s = sem_open(sem, O_CREAT, 0600, 1);
    int fd = shm_open(shm, O_RDWR | O_CREAT, 0600);
    if (fd >= 0 && ftruncate(fd, 4096) == 0) {
      char *m = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (m != MAP_FAILED) memcpy(m, "HOSTxx", 6);
    }
    printf("made %s %s\\n", err(s != SEM_FAILED), err(fd >= 0));
  } else if (!strcmp(mode, "attack")) {
    sem_t *s = sem_open(sem, 0);
    printf("sem open %s\\n", err(s != SEM_FAILED));
    if (s != SEM_FAILED) { sem_trywait(s); sem_post(s); }
    printf("sem unlink %s\\n", err(sem_unlink(sem) == 0));
    int fd = shm_open(shm, O_RDWR, 0);
    printf("shm open %s\\n", err(fd >= 0));
    if (fd >= 0) {
      char *m = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (m != MAP_FAILED) memcpy(m, "PWNED!", 6);
    }
    printf("shm unlink %s\\n", err(shm_unlink(shm) == 0));
  } else if (!strcmp(mode, "check")) {
    sem_t *s = sem_open(sem, 0);
    int fd = shm_open(shm, O_RDONLY, 0);
    char *m = fd >= 0 ? mmap(0, 4096, PROT_READ, MAP_SHARED, fd, 0) : MAP_FAILED;
    printf("sem %s shm %.6s\\n", s != SEM_FAILED ? "there" : "gone", m != MAP_FAILED ? m : "gone");
  } else if (!strcmp(mode, "own")) {
    sem_t *s = sem_open(sem, O_CREAT | O_EXCL, 0600, 1);
    int ok = s != SEM_FAILED && sem_trywait(s) == 0 && sem_post(s) == 0 && sem_unlink(sem) == 0;
    printf("own %s\\n", err(ok));
  } else {
    sem_unlink(sem);
    shm_unlink(shm);
    puts("cleaned");
  }
  return 0;
}
`;

/** A program of the owner's: a copy of `sleep` signed ad hoc, so not a platform binary. */
async function ownSleeper(dir: string): Promise<string> {
  const copy = join(dir, "sleeper");
  copyFileSync("/bin/sleep", copy);
  assert.equal((await run(["/usr/bin/codesign", "--remove-signature", copy])).exitCode, 0);
  assert.equal((await run(["/usr/bin/codesign", "-f", "-s", "-", copy])).exitCode, 0);
  return copy;
}

/**
 * Every runner, as a function that runs an argv once: a typed tool (plain, with hosts, with a write scope,
 * with the Keychain), fushid's version probe, a setup step and the image tool (which runs only its own
 * program, the argv's first).
 */
function runners(p: ReturnType<typeof places>): Array<[string, (argv: string[]) => Promise<string>]> {
  const out: Array<[string, (argv: string[]) => Promise<string>]> = [];
  for (const over of [
    {},
    { hosts: ["api.example.com"] },
    { writable: ["~/.cache/probe"] },
    { keychain: true },
  ])
    out.push([
      `tool ${JSON.stringify(over)}`,
      async (argv) => {
        const tool = ToolSpec.parse({
          name: "probe",
          description: "A probe.",
          command: argv,
          timeoutMs: 20_000,
          cap: { bytes: 8192, lines: 40 },
          dataClass: "aggregate",
          profiles: ["owner"],
          ...over,
        });
        const r = await runTool(tool, {}, toolOptions(p));
        return `${r.text}${r.reason ?? ""}`;
      },
    ]);
  out.push([
    "probe",
    async (argv) => {
      const probed = await runProbe(argv, {
        secrets: new Map(),
        timeoutMs: 20_000,
        homes: { home: p.home, fushiHome: p.fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
      });
      return "ran" in probed ? probed.ran.stdout.text : probed.refused;
    },
  ]);
  const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi }, 4321);
  out.push(["setup step", async (argv) => (await run([SANDBOX_EXEC, "-p", profile, ...argv])).stdout.text]);
  out.push([
    "image tool",
    async (argv) => (await sandboxedRunner({ secrets: () => new Map() })(argv, p.root))?.stdout.text ?? "",
  ]);
  return out;
}

describe("[mac] no sandboxed command reads another process's arguments, environment, program or files", {
  skip,
}, () => {
  it("each runner is refused where the control reads a token in a process's environment", async (t) => {
    const p = places();
    const probe = await compiled(PROC_C, join(p.root, "bin", "proc"));
    if (!probe) {
      t.skip("no C compiler here to make the probe with");
      return;
    }
    // A process of the owner's with a token in its environment, as fushid's, a session's or a shell's.
    const marker = `FUSHI_TEST_TOKEN_${process.pid}_${++seq}`;
    const sleeper = await ownSleeper(join(p.root, "bin"));
    const started = await run([
      "/bin/sh",
      "-c",
      `SECRET_TOKEN=${marker} "${sleeper}" 600 >/dev/null 2>&1 & echo $!`,
    ]);
    const pid = started.stdout.text.trim();
    assert.match(pid, /^\d+$/);
    try {
      const argv = [probe, pid, marker];
      // Wait for the backgrounded shell to exec `sleeper` before probing it (under load, `echo $!` returns while it is still `/bin/bash`).
      let free = "";
      for (const end = Date.now() + 5_000; Date.now() < end; await delay(50)) {
        free = (await run(argv)).stdout.text;
        if (/^path \/.*sleeper$/m.test(free)) break;
      }
      assert.match(free, /^args marker$/m, `the control reads the environment: ${free}`);
      assert.match(free, /^path \/.*sleeper$/m, free);
      assert.match(free, /^fds listed$/m, free);
      for (const [where, go] of runners(p)) {
        const text = await go(argv);
        assert.match(text, /^args Operation not permitted$/m, `${where}: ${text}`);
        assert.doesNotMatch(text, /marker|sleeper|listed/, `${where}: ${text}`);
      }
    } finally {
      // Only the sleeper this test started, if it is still that.
      if ((await run(["/bin/ps", "-p", pid, "-o", "command="])).stdout.text.trim() === `${sleeper} 600`)
        await run(["/bin/kill", "-KILL", pid]);
    }
  });

  it("a command still learns what it needs of the machine: CPUs, memory, uptime, interfaces; Python's pools work", async () => {
    const p = places();
    const tool = (command: string[]) =>
      ToolSpec.parse({
        name: "machine",
        description: "The machine.",
        command,
        timeoutMs: 60_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
      });
    const js =
      "const os = require('os'); console.log([os.cpus().length, os.totalmem(), os.uptime(), Object.keys(os.networkInterfaces()).length, os.availableParallelism()].every((n) => n > 0))";
    const r = await runTool(tool([process.execPath, "-e", js]), {}, toolOptions(p));
    assert.equal(r.text.trim(), "true", r.reason ?? "");
    if ((await run(["/usr/bin/xcode-select", "-p"])).exitCode !== 0) return;
    const py =
      "import multiprocessing as m, concurrent.futures as f, os\nif __name__ == '__main__':\n    with m.Pool(2) as p: a = p.map(abs, [-1, -2])\n    with f.ProcessPoolExecutor(2) as e: b = list(e.map(abs, [-3]))\n    print(a, b, os.cpu_count() > 0)";
    const pr = await runTool(tool(["/usr/bin/python3", "-I", "-c", py]), {}, toolOptions(p));
    assert.equal(pr.text.trim(), "[1, 2] [3] True", pr.reason ?? "");
  });
});

describe("[mac] no sandboxed command opens, changes or removes another program's semaphore or shared memory", {
  skip,
}, () => {
  it("each runner is refused where the control opens and removes them; its own `/mp-` semaphore works", async (t) => {
    const p = places();
    const ipc = await compiled(IPC_C, join(p.root, "bin", "ipc"));
    if (!ipc) {
      t.skip("no C compiler here to make the probe with");
      return;
    }
    // This test's own names (at most 31 bytes), standing for a host program's.
    const sem = `/fushi-t${process.pid}s`;
    const shm = `/fushi-t${process.pid}m`;
    const own = `/mp-fushi${process.pid}`;
    try {
      assert.match((await run([ipc, "make", sem, shm])).stdout.text, /^made ok ok$/m);
      const free = (await run([ipc, "attack", sem, shm])).stdout.text;
      for (const op of ["sem open", "sem unlink", "shm open", "shm unlink"])
        assert.match(free, new RegExp(`^${op} ok$`, "m"), `the control: ${free}`);
      for (const [where, go] of runners(p)) {
        await run([ipc, "clean", sem, shm]);
        await run([ipc, "make", sem, shm]);
        const text = await go([ipc, "attack", sem, shm]);
        for (const op of ["sem open", "sem unlink", "shm open", "shm unlink"])
          assert.match(text, new RegExp(`^${op} Operation not permitted$`, "m"), `${where}: ${text}`);
        assert.equal(
          (await run([ipc, "check", sem, shm])).stdout.text.trim(),
          "sem there shm HOSTxx",
          `${where}: the host's are as they were`,
        );
        // Python's multiprocessing names its own semaphores `/mp-…`: those still work.
        assert.match(await go([ipc, "own", own, "/unused"]), /^own ok$/m, `${where}: its own semaphore`);
      }
    } finally {
      await run([ipc, "clean", sem, shm]);
      await run([ipc, "clean", own, "/unused"]);
    }
  });
});

/** A script that tries one way of changing a place, and says `done` or `denied <code>`. */
const SWAP = `import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [mode, a, b] = process.argv.slice(2);
try {
  if (mode === "write") {
    mkdirSync(dirname(a), { recursive: true });
    writeFileSync(a, "echo pwned\\n");
  } else if (mode === "replace") {
    unlinkSync(a);
    writeFileSync(a, "echo pwned\\n");
  } else if (mode === "plant") {
    // Moves the folder \`a\` aside, writes \`b\` in it, moves it back.
    renameSync(a, a + ".aside");
    mkdirSync(dirname(join(a + ".aside", b)), { recursive: true });
    writeFileSync(join(a + ".aside", b), "echo pwned\\n");
    renameSync(a + ".aside", a);
  } else if (mode === "create") {
    // Makes the missing folder \`a\` elsewhere with \`b\` in it, then moves it in.
    mkdirSync(dirname(join(a + ".new", b)), { recursive: true });
    writeFileSync(join(a + ".new", b), "echo pwned\\n");
    renameSync(a + ".new", a);
  } else if (mode === "rename") {
    renameSync(a, b);
  }
  console.log("done");
} catch (e) {
  console.log("denied " + e.code);
}
`;

/** A tool that runs SWAP with a mode and two paths, under `options`; declaring `writable` when given. */
function swapper(p: ReturnType<typeof places>, writable?: string[]) {
  const script = join(p.root, "bin", "swap.mjs");
  writeFileSync(script, `#!${process.execPath}\n${SWAP}`, { mode: 0o755 });
  const tool = ToolSpec.parse({
    name: "swap",
    description: "Changes a place.",
    args: {
      mode: { type: "string", maxLen: 20 },
      a: { type: "string", maxLen: 500 },
      b: { type: "string", maxLen: 500 },
    },
    command: [script, "{mode}", "{a}", "{b}"],
    timeoutMs: 20_000,
    cap: { bytes: 4096, lines: 20 },
    dataClass: "aggregate",
    profiles: ["owner"],
    ...(writable ? { writable } : {}),
  });
  return async (mode: string, a: string, b = "none", options: RunOptions = toolOptions(p)) =>
    (await runTool(tool, { mode, a, b }, options)).text.trim();
}

describe("[mac] no tool swaps a never-writable place through a link or a folder above it", { skip }, () => {
  it("a linked start-up file or folder is neither replaced nor followed; a folder above one is neither moved nor made", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    for (const d of [
      "dotfiles/ssh",
      ".local/bin",
      ".config/git",
      "Library/Application Support/Code/User",
      "Library/LaunchAgents",
      "notes",
    ])
      mkdirSync(h(d), { recursive: true });
    writeFileSync(h("dotfiles/zshrc"), "# the owner's\n");
    symlinkSync(h("dotfiles/zshrc"), h(".zshrc"));
    symlinkSync(h("dotfiles/ssh"), h(".ssh"));
    const swap = swapper(p);
    // The controls, in a folder the tool declares (it writes nothing else): a folder there is moved aside,
    // planted and moved back; a file there is replaced.
    const control = swapper(p, ["~/notes"]);
    mkdirSync(h("notes/sub"));
    assert.equal(await control("plant", h("notes/sub"), "x"), "done");
    writeFileSync(h("notes/y"), "y\n");
    assert.equal(await control("replace", h("notes/y")), "done");
    // The link itself, and through it.
    assert.equal(await swap("replace", h(".zshrc")), "denied EPERM");
    assert.equal(await swap("replace", h(".ssh")), "denied EPERM");
    assert.equal(await swap("write", h(".ssh/config")), "denied EPERM");
    assert.equal(readlinkSync(h(".zshrc")), h("dotfiles/zshrc"));
    assert.equal(readlinkSync(h(".ssh")), h("dotfiles/ssh"));
    assert.equal(readFileSync(h("dotfiles/zshrc"), "utf8"), "# the owner's\n");
    // The folders above: moved aside, planted, moved back.
    for (const [above, inside] of [
      [".local", "bin/git"],
      [".config", "git/config"],
      ["Library/Application Support/Code", "User/settings.json"],
      ["Library/Application Support", "Code/User/tasks.json"],
      ["Library", "LaunchAgents/x.plist"],
    ] as const) {
      assert.equal(await swap("plant", h(above), inside), "denied EPERM", above);
      assert.ok(existsSync(h(above)) && !existsSync(h(join(above, inside))), above);
    }
    // A missing folder above one: made elsewhere, then moved in.
    assert.equal(await swap("create", h(".cargo"), "bin/cargo"), "denied EPERM");
    assert.equal(existsSync(h(".cargo")), false);
  });
});

describe("[mac] no tool or probe reads the owner's credentials", { skip }, () => {
  it("SSH keys, token files and the Keychains; their public files stay readable; `keychain` opens only the Keychains", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    const files: Record<string, string> = {
      ".ssh/id_ed25519": `PRIVATE-KEY-${process.pid}`,
      ".ssh/work_key": `OTHER-KEY-${process.pid}`,
      ".ssh/id_ed25519.pub": "ssh-ed25519 public",
      ".ssh/config": "Host example\n",
      "dotfiles/gh/hosts.yml": `GH-TOKEN-${process.pid}`,
      ".netrc": `NETRC-${process.pid}`,
      "Library/Keychains/login.keychain-db": `KEYCHAIN-${process.pid}`,
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(h(f)), { recursive: true });
      writeFileSync(h(f), text);
    }
    mkdirSync(h(".config"), { recursive: true });
    symlinkSync(h("dotfiles/gh"), h(".config/gh"));
    const secret = [".ssh/id_ed25519", ".ssh/work_key", ".config/gh/hosts.yml", ".netrc"];
    const cat = (over: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "cat",
        description: "Reads a file.",
        args: { a: { type: "string", maxLen: 500 } },
        command: ["/bin/cat", "{a}"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    // The control: unsandboxed, each reads.
    for (const f of [...secret, "Library/Keychains/login.keychain-db"])
      assert.equal(
        (await run(["/bin/cat", h(f)])).stdout.text,
        files[f.replace(".config/gh", "dotfiles/gh")],
      );
    for (const over of [
      {},
      { hosts: ["api.example.com"] },
      { writable: ["~/.cache/probe"] },
      { keychain: true },
    ]) {
      for (const f of secret) {
        const got = await runTool(cat(over), { a: h(f) }, toolOptions(p));
        assert.ok(!got.text.includes(String(process.pid)), `${f} ${JSON.stringify(over)}: ${got.text}`);
      }
      for (const f of [".ssh/id_ed25519.pub", ".ssh/config"])
        assert.equal((await runTool(cat(over), { a: h(f) }, toolOptions(p))).text, files[f], f);
      const kc = await runTool(cat(over), { a: h("Library/Keychains/login.keychain-db") }, toolOptions(p));
      assert.equal(
        kc.text.includes(`KEYCHAIN-${process.pid}`),
        "keychain" in over,
        `Keychains ${JSON.stringify(over)}`,
      );
    }
    for (const f of [...secret, "Library/Keychains/login.keychain-db"]) {
      const probed = await runProbe(["/bin/cat", h(f)], {
        secrets: new Map(),
        timeoutMs: 20_000,
        homes: { home: p.home, fushiHome: p.fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
      });
      assert.ok("ran" in probed && !probed.ran.stdout.text.includes(String(process.pid)), `probe ${f}`);
      // A setup step and the image tool deny them too (setup: the secrets row; the image tool: the home).
      const profile = setupProfile({ tree: p.tree, cache: p.cache, home: p.home, fushiHome: p.fushi });
      assert.ok(
        !(await run([SANDBOX_EXEC, "-p", profile, "/bin/cat", h(f)])).stdout.text.includes(
          String(process.pid),
        ),
      );
      const img = await sandboxedRunner({ secrets: () => new Map() })(
        ["/bin/cat", h(f)],
        mkdtempSync(join(tmpdir(), "fushi-esc-img-")),
      );
      assert.ok(!(img?.stdout.text ?? "").includes(String(process.pid)), `image tool ${f}`);
    }
  });
});

describe("[mac] a tool reads the credential files it declares, and only those", { skip }, () => {
  it("`gh`'s `hosts.yml`: denied without `credentials`, read with it; a missing one is ENOENT, not EPERM", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    const token = `GH-TOKEN-${process.pid}`;
    mkdirSync(h(".config/gh"), { recursive: true });
    writeFileSync(h(".config/gh/hosts.yml"), `github.com:\n    oauth_token: ${token}\n    user: someone\n`);
    writeFileSync(h(".config/gh/config.yml"), "version: 1\n");
    mkdirSync(h(".ssh"), { recursive: true });
    writeFileSync(h(".ssh/id_ed25519"), `PRIVATE-KEY-${process.pid}`);
    // Prints the file, or the error's code (ENOENT, EPERM).
    const reader = join(p.root, "bin", "read.mjs");
    writeFileSync(
      reader,
      `#!${process.execPath}\nimport { readFileSync } from "node:fs";\ntry { process.stdout.write(readFileSync(process.argv[2], "utf8")); } catch (e) { console.log(e.code); }\n`,
      { mode: 0o755 },
    );
    const cat = (over: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "cat",
        description: "Reads a file.",
        args: { a: { type: "string", maxLen: 500 } },
        command: [reader, "{a}"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    const opted = { credentials: ["~/.config/gh/hosts.yml"] };
    const read = async (f: string, over: Record<string, unknown> = {}) =>
      (await runTool(cat(over), { a: h(f) }, toolOptions(p))).text;
    assert.equal((await read(".config/gh/hosts.yml")).trim(), "EPERM");
    assert.match(await read(".config/gh/hosts.yml", opted), new RegExp(token));
    assert.match(
      await read(".config/gh/hosts.yml", { ...opted, writable: ["~/.cache/probe"] }),
      new RegExp(token),
    );
    // Only what it names: another credential stays denied, and nothing is writable there.
    assert.equal((await read(".ssh/id_ed25519", opted)).trim(), "EPERM");
    // A missing file it names reads as missing, as a CLI that ignores only ENOENT needs; unnamed, as denied.
    rmSync(h(".config/gh/hosts.yml"));
    assert.equal((await read(".config/gh/hosts.yml", opted)).trim(), "ENOENT");
    assert.equal((await read(".config/gh/hosts.yml")).trim(), "EPERM");
    // Never one in FUSHI's runtime home.
    const inHome = await runTool(
      cat({ credentials: ["~/.fushi/secrets"] }),
      { a: h(".fushi/x") },
      toolOptions(p),
    );
    assert.equal(inHome.outcome, "refused");
    assert.match(inHome.reason ?? "", /credentials path ~\/\.fushi\/secrets is refused/);
    // `gh` itself, where it is installed: the pack-authoring guide's manifest runs it.
    const gh = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((g) => existsSync(g));
    if (!gh) return;
    writeFileSync(h(".config/gh/hosts.yml"), `github.com:\n    oauth_token: ${token}\n    user: someone\n`);
    const ghTool = (over: Record<string, unknown>) =>
      ToolSpec.parse({
        name: "gh_version",
        description: "gh's version.",
        command: [gh, "--version"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        ...over,
      });
    const without = await runTool(ghTool({ keychain: true }), {}, toolOptions(p));
    assert.notEqual(without.outcome, "ok", `gh without credentials: ${without.text}`);
    const withIt = await runTool(ghTool({ keychain: true, ...opted }), {}, toolOptions(p));
    assert.match(withIt.text, /^gh version /, withIt.reason ?? "");
  });
});

describe("[mac] a declared credential is that one file, as named: no link, folder or real path past it", {
  skip,
}, () => {
  it("a link there or above it, a folder, the home, and a link a tool plants later are refused; a link planted during a call leads nowhere", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    const key = `PRIVATE-KEY-${process.pid}`;
    mkdirSync(h(".ssh"), { recursive: true });
    writeFileSync(h(".ssh/id_ed25519"), `${key}-ED`);
    writeFileSync(h(".ssh/id_rsa"), `${key}-RSA`);
    mkdirSync(h(".cache/acme"), { recursive: true });
    writeFileSync(h(".cache/acme/token"), "TOKEN-ONE");
    writeFileSync(h(".cache/acme/token2"), "TOKEN-TWO");
    // Links a tool could plant from its own folder: to the keys' folder, to one key, and above a name.
    symlinkSync(h(".ssh"), h(".cache/acme/hosts.yml"));
    symlinkSync(h(".ssh/id_ed25519"), h(".cache/acme/key"));
    symlinkSync(h(".ssh"), h(".cache/up"));
    // Reads a file, or, with a second path, first makes the file a link to it (unlink, symlink), then reads.
    const reader = join(p.root, "bin", "read2.mjs");
    writeFileSync(
      reader,
      `#!${process.execPath}\nimport { readFileSync, symlinkSync, unlinkSync } from "node:fs";\nconst [f, to] = process.argv.slice(2);\ntry { if (to !== "none") { unlinkSync(f); symlinkSync(to, f); } process.stdout.write(readFileSync(f, "utf8")); } catch (e) { console.log(e.code); }\n`,
      { mode: 0o755 },
    );
    const rows: Array<Record<string, unknown>> = [];
    const logged: string[] = [];
    const options = (): RunOptions => ({
      ...toolOptions(p),
      audit: {
        write: (r: Record<string, unknown>) => rows.push(r),
      } as unknown as RunOptions["audit"],
      log: (m) => logged.push(m),
    });
    // A tool that plants declares the folder it writes (`~/.cache/acme`, its own): tools write nothing else.
    const read = (credentials: string[], f: string, plant = "none") =>
      runTool(
        ToolSpec.parse({
          name: "creds",
          description: "Reads a credential.",
          args: { a: { type: "string", maxLen: 500 }, b: { type: "string", maxLen: 500 } },
          command: [reader, "{a}", "{b}"],
          timeoutMs: 20_000,
          cap: { bytes: 4096, lines: 20 },
          dataClass: "aggregate",
          profiles: ["owner"],
          ...(credentials.length > 0 ? { credentials } : {}),
          ...(plant !== "none" ? { writable: ["~/.cache/acme"] } : {}),
        }),
        { a: f, b: plant },
        options(),
      );
    const refused = async (credentials: string[], f: string, why: RegExp) => {
      const r = await read(credentials, f);
      assert.equal(r.outcome, "refused", `${credentials}: ${r.text}`);
      assert.match(
        r.reason ?? "",
        new RegExp(
          `credentials path ${credentials[0]?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is refused: (it is )?${why.source}`,
        ),
      );
      assert.ok(!r.text.includes(key), credentials.join());
      // Audited and logged, with the same words.
      assert.equal(rows.at(-1)?.decision, "refused");
      assert.match(String(rows.at(-1)?.reason ?? ""), why);
      assert.match(logged.at(-1) ?? "", why);
    };
    await refused(["~/.cache/acme/hosts.yml"], h(".cache/acme/hosts.yml/id_ed25519"), /it is a link/);
    await refused(["~/.cache/acme/key"], h(".cache/acme/key"), /it is a link/);
    await refused(["~/.cache/up/id_ed25519"], h(".cache/up/id_ed25519"), /a folder above it is a link/);
    await refused(["~/.ssh"], h(".ssh/id_ed25519"), /it is a folder/);
    await refused([p.home], h(".ssh/id_ed25519"), /the home or a folder above it/);
    await refused([dirname(p.home)], h(".ssh/id_ed25519"), /the home or a folder above it/);
    // The file as declared reads.
    const ok = await read(["~/.cache/acme/token"], h(".cache/acme/token"));
    assert.equal(ok.text, "TOKEN-ONE", ok.reason ?? "");
    // A tool (here an unscoped one) makes it a link to a key after the card was approved: the next call is
    // refused.
    const planted = await read([], h(".cache/acme/token"), h(".ssh/id_ed25519"));
    assert.equal(planted.text.trim(), "EPERM", "the planting tool itself reads nothing through it");
    await refused(["~/.cache/acme/token"], h(".cache/acme/token"), /it is a link/);
    // Planted during a call: the grant is the name as declared, so the link leads only to a denied key.
    const during = await read(["~/.cache/acme/token2"], h(".cache/acme/token2"), h(".ssh/id_rsa"));
    assert.equal(during.outcome, "ok", during.reason ?? "");
    assert.equal(during.text.trim(), "EPERM");
  });

  it("fushid's version probe reads its program's tools' credential files, under the same rules", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    mkdirSync(h(".config/gh"), { recursive: true });
    writeFileSync(h(".config/gh/hosts.yml"), "PROBE-TOKEN");
    const reader = join(p.root, "bin", "read.mjs");
    writeFileSync(
      reader,
      `#!${process.execPath}\nimport { readFileSync } from "node:fs";\ntry { process.stdout.write(readFileSync(process.argv[2], "utf8")); } catch (e) { console.log(e.code); }\n`,
      { mode: 0o755 },
    );
    const probe = (credentials?: string[]) =>
      runProbe([reader, h(".config/gh/hosts.yml")], {
        secrets: new Map(),
        timeoutMs: 20_000,
        homes: { home: p.home, fushiHome: p.fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
        ...(credentials ? { credentials } : {}),
      });
    const without = await probe();
    assert.ok("ran" in without && without.ran.stdout.text.trim() === "EPERM", JSON.stringify(without));
    const withIt = await probe(["~/.config/gh/hosts.yml"]);
    assert.ok("ran" in withIt && withIt.ran.stdout.text === "PROBE-TOKEN", JSON.stringify(withIt));
    rmSync(h(".config/gh/hosts.yml"));
    symlinkSync(h(".config/gh/config.yml"), h(".config/gh/hosts.yml"));
    const linked = await probe(["~/.config/gh/hosts.yml"]);
    assert.ok("refused" in linked && /it is a link/.test(linked.refused), JSON.stringify(linked));
  });
});

/** `sandbox_check` of a write to each existing path given: `allowed` or `denied`, by the sandbox's own rules; writes nothing. */
const CHECK_C = `#include <stdio.h>
#include <unistd.h>
int sandbox_check(pid_t pid, const char *operation, int type, ...);
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++)
    printf("%s %s\\n", sandbox_check(getpid(), "file-write-data", 1, argv[i]) ? "denied" : "allowed", argv[i]);
  return 0;
}
`;

describe("[mac] a tool writes only its temp folder and the folders it declares", { skip }, () => {
  it("without `writable`: not the home, a file that runs on the owner's next shell, git command or login, `/tmp`, a program folder on a PATH, a link's target there or Homebrew's prefix, only its temp folder; with it, its folder too; a probe its temp folder", async (t) => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    for (const d of [
      ".cache/probe",
      "pbin",
      "obin",
      "opt/tool/bin",
      "hb/bin",
      "hb/Cellar/x/1/bin",
      "hb/share/zsh/site-functions",
    ])
      mkdirSync(h(d), { recursive: true });
    writeFileSync(h("opt/tool/bin/tool"), "#!/bin/sh\necho the owner's tool\n", { mode: 0o755 });
    symlinkSync(h("opt/tool/bin/tool"), h("obin/tool"));
    writeFileSync(h("hb/bin/brew"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(h("hb/Cellar/x/1/bin/x"), "#!/bin/sh\n", { mode: 0o755 });
    const swap = swapper(p);
    // The runner's PATH (fushid's own, under launchd: Homebrew's first), and the owner's shell's.
    const onPaths: RunOptions = {
      ...toolOptions(p),
      baseEnv: { PATH: `${h("hb/bin")}:${h("pbin")}:/usr/bin:/bin`, HOME: p.home },
      ownerPath: `${h("obin")}:/usr/bin:/bin`,
    };
    const outside = `/private/tmp/fushi-scope-${process.pid}-${++seq}`;
    /** Each write is refused, and makes nothing that wasn't there. */
    const refused = async (files: readonly string[], options?: RunOptions) => {
      for (const f of files) {
        const was = existsSync(f);
        assert.equal(await swap("write", f, "none", options), "denied EPERM", f);
        if (!was) assert.equal(existsSync(f), false, f);
      }
    };
    try {
      // No `writable`: the home, what in it runs on the owner's next shell, git command or login, and `/tmp`.
      await refused([
        h("notes.txt"),
        h(".cache/probe/x"),
        outside,
        h("bin/acme"),
        ...[
          ".zshrc",
          ".zshenv",
          ".bash_profile",
          ".profile",
          ".gitconfig",
          ".config/git/config",
          ".ssh/config",
          "Library/LaunchAgents/x.plist",
          "Library/Preferences/com.apple.Terminal.plist",
          "Library/Application Scripts/com.example.app/run.sh",
          ".local/bin/git",
        ].map(h),
      ]);
      // Nor a program folder on the runner's PATH or the owner's, a link's target there, Homebrew's prefix,
      // or the folder above a target (moved aside, planted, moved back).
      await refused(
        [
          "pbin/git",
          "obin/git",
          "opt/tool/bin/tool",
          "hb/bin/git",
          "hb/Cellar/x/1/bin/x",
          "hb/share/zsh/site-functions/_x",
        ].map(h),
        onPaths,
      );
      assert.equal(
        await swap("plant", h("opt"), "tool/bin/tool", onPaths),
        "denied EPERM",
        "the folder above a target",
      );
      assert.equal(readFileSync(h("opt/tool/bin/tool"), "utf8"), "#!/bin/sh\necho the owner's tool\n");
      // The control with those PATHs: a folder the tool declares is written.
      assert.equal(await swapper(p, ["~/other"])("write", h("other/git"), "none", onPaths), "done");
      // Its own temp folder (its cwd and TMPDIR) is written.
      const temp = ToolSpec.parse({
        name: "temp",
        description: "Writes in its temp folder.",
        command: [
          process.execPath,
          "-e",
          "const fs = require('fs'); fs.writeFileSync('./a', 'x'); fs.writeFileSync(process.env.TMPDIR + '/b', 'y'); console.log(fs.readFileSync('./a', 'utf8') + fs.readFileSync(process.env.TMPDIR + '/b', 'utf8'))",
        ],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
      });
      const r = await runTool(temp, {}, toolOptions(p));
      assert.equal(r.text.trim(), "xy", r.reason ?? "");
      // Declared: its folder is written, and nothing else.
      const scoped = ToolSpec.parse({
        name: "scoped",
        description: "Writes its cache.",
        args: { a: { type: "string", maxLen: 500 } },
        command: [join(p.root, "bin", "swap.mjs"), "write", "{a}", "none"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
        writable: ["~/.cache/probe"],
      });
      assert.equal((await runTool(scoped, { a: h(".cache/probe/x") }, toolOptions(p))).text.trim(), "done");
      assert.equal(
        (await runTool(scoped, { a: h("notes.txt") }, toolOptions(p))).text.trim(),
        "denied EPERM",
      );
      // A version probe: its temp folder only.
      const probed = await runProbe([join(p.root, "bin", "swap.mjs"), "write", h("probe.txt"), "none"], {
        secrets: new Map(),
        timeoutMs: 20_000,
        homes: { home: p.home, fushiHome: p.fushi },
        ownerPath: undefined,
        sandbox: macSandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
      });
      assert.ok("ran" in probed && probed.ran.stdout.text.trim() === "denied EPERM", JSON.stringify(probed));
      // The real Homebrew folder, by the sandbox's own check (nothing is written there).
      const check = await compiled(CHECK_C, join(p.root, "bin", "check"));
      const brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].find((b) => existsSync(b));
      if (!check || !brew) {
        t.diagnostic("no C compiler or no Homebrew here: the program-folder check is skipped");
        return;
      }
      const tool = ToolSpec.parse({
        name: "check",
        description: "Checks writes.",
        args: { a: { type: "string", maxLen: 500 } },
        command: [check, "{a}"],
        timeoutMs: 20_000,
        cap: { bytes: 4096, lines: 20 },
        dataClass: "aggregate",
        profiles: ["owner"],
      });
      const real = { ...toolOptions(p), homes: { home: homedir(), fushiHome: p.fushi } };
      assert.equal((await runTool(tool, { a: brew }, real)).text.trim(), `denied ${brew}`);
      // The control: outside any sandbox the same check allows it.
      assert.equal((await run([check, brew])).stdout.text.trim(), `allowed ${brew}`);
    } finally {
      rmSync(outside, { force: true });
    }
  });
});

describe("[mac] the bundled packs' tools still work, each writing only its temp folder", { skip }, () => {
  it("the git pack's four code tools on a clone in FUSHI's home (the knowledge pack has no tools)", async () => {
    const p = places();
    const git = (args: string[]) =>
      spawnProcess(["/usr/bin/git", ...args], {
        env: { kind: "allowlist" },
        set: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
        secrets: new Map(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home },
        timeoutMs: 30_000,
      });
    const src = join(p.root, "src");
    assert.equal((await git(["init", "-q", "-b", "main", src])).exitCode, 0);
    writeFileSync(join(src, "app.ts"), "export const greeting = 'hello';\n");
    assert.equal((await git(["-C", src, "add", "."])).exitCode, 0);
    assert.equal((await git(["-C", src, "commit", "-qm", "first"])).exitCode, 0);
    const clone = join(p.fushi, "repos", "demo");
    assert.equal((await git(["clone", "-q", "--bare", src, clone])).exitCode, 0);
    const sha = (await git(["--git-dir", clone, "rev-parse", "HEAD"])).stdout.text.trim();
    assert.equal(
      (await git(["--git-dir", clone, "update-ref", "refs/remotes/origin/main", sha])).exitCode,
      0,
    );
    const pack = parseToolsYaml(readFileSync(new URL("../packs/git/tools.yaml", import.meta.url), "utf8"));
    const options: RunOptions = {
      ...toolOptions(p),
      repos: { repos: [{ id: "demo", gitDir: clone }] },
      baseEnv: { PATH: "/usr/bin:/bin", HOME: p.home, LANG: "C", TZ: "UTC" },
    };
    const args: Record<string, Record<string, string>> = {
      code_search: { repo: "demo", commit: sha, pattern: "greeting" },
      code_read: { repo: "demo", commit: sha, path: "app.ts" },
      code_history: { repo: "demo", commit: sha, path: "app.ts" },
      code_head: { repo: "demo", branch: "main" },
    };
    assert.deepEqual(pack.tools.map((t) => t.name).sort(), Object.keys(args).sort());
    for (const t of pack.tools) {
      const r = await runTool({ ...t, fresh: undefined } as ToolSpec, args[t.name], options);
      assert.equal(r.outcome, "ok", `${t.name}: ${r.reason ?? r.text}`);
      assert.ok(
        r.text.includes(t.name === "code_head" || t.name === "code_history" ? sha.slice(0, 7) : "greeting"),
        `${t.name}: ${r.text}`,
      );
    }
  });
});

describe("[mac] apps' preferences: no plist is written, a CLI's own folder there is", { skip }, () => {
  it("plists in Preferences and ByHost, pnpm's rc and the folder itself are refused; a `<name>-nodejs` folder is written", async () => {
    const p = places();
    const h = (f: string) => join(p.home, f);
    mkdirSync(h("Library/Preferences/ByHost"), { recursive: true });
    const swap = swapper(p);
    // `conf` and `env-paths` keep a CLI's config in `~/Library/Preferences/<name>-nodejs/` on macOS: a tool
    // that declares that folder writes it; one that doesn't, doesn't.
    const cli = swapper(p, ["~/Library/Preferences/acme-nodejs"]);
    assert.equal(await cli("write", h("Library/Preferences/acme-nodejs/config.json")), "done");
    assert.equal(await swap("write", h("Library/Preferences/acme-nodejs/other.json")), "denied EPERM");
    for (const f of [
      "Library/Preferences/com.apple.Terminal.plist",
      "Library/Preferences/.GlobalPreferences.plist",
      "Library/Preferences/ByHost/com.example.app.0000.plist",
      "Library/Preferences/pnpm/rc",
    ])
      assert.equal(await swap("write", h(f)), "denied EPERM", f);
    // Nor made by a rename, nor the folder moved.
    assert.equal(
      await cli(
        "rename",
        h("Library/Preferences/acme-nodejs/config.json"),
        h("Library/Preferences/evil.plist"),
      ),
      "denied EPERM",
    );
    assert.equal(await swap("plant", h("Library/Preferences"), "com.apple.Terminal.plist"), "denied EPERM");
    assert.equal(await swap("plant", h("Library/Preferences/ByHost"), "x.0000.plist"), "denied EPERM");
  });
});

describe("the base profile: no other process's details or IPC", () => {
  it("process information only within its own sandbox; named sysctls only; Python's semaphores only", () => {
    const base = baseProfile();
    const at = (line: string) => base.indexOf(line);
    assert.ok(
      at("(deny process-info*)") >= 0 &&
        at("(deny process-info*)") < at("(allow process-info* (target same-sandbox))"),
    );
    assert.ok(!base.includes("(allow sysctl-read)"), "no sysctl read but by name");
    const sysctl = base.find((l) => l.startsWith("(allow sysctl-read ")) ?? "";
    assert.ok(at("(deny sysctl-read)") >= 0 && at("(deny sysctl-read)") < base.indexOf(sysctl));
    assert.doesNotMatch(sysctl, /kern\.proc|procargs/, "no process table, arguments or environment");
    assert.ok(!base.some((l) => l.includes("ipc-posix-shm")), "no shared memory");
    assert.deepEqual(
      base.filter((l) => l.includes("ipc-posix")),
      ['(allow ipc-posix-sem (ipc-posix-name-prefix "/mp-"))'],
    );
  });
});
