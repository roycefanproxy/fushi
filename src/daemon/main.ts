#!/usr/bin/env node
// fushid entry point, over the built-in module map (./modules.ts). `--check` validates config and secrets,
// then exits (./config.ts); `--adapter-check` runs the chat adapter's live check (./adapter-check.ts);
// otherwise fushid loads its config (failing closed), opens the registry, builds every component
// (./compose.ts) and runs the startup state machine (./lifecycle.ts) with the configured adapter (a start
// with another adapter than the registry records is refused), whose events go through the intake (dedup, the audited ACL decision, then the
// router (T6) and the owner-command stubs). When the adapter first connects, the history read fetches what
// was sent while fushid was down into the arrived-while-away list, and the controls card (Stop/Start, the
// owner's DM's top notice or pinned there) is checked, posted or brought up to date; from then on it
// follows every state, kill-switch and session-count change, and a clean shutdown marks it down. On the
// first start the card goes to the owner by the ID in acl.yaml, which records the owner's DM; every owner
// notice goes out the same way (OwnerDm).
//
// T16: run by launchd (the LaunchAgent `fushi install` writes) or by hand. A refused start exits 78, so
// launchd tries again every 30 s and picks up a fix; under launchd the owner also gets a macOS notification,
// at most one an hour. SIGTERM, SIGINT and `daemon.shutdown` begin the clean shutdown (./shutdown.ts),
// which exits 0 (launchd leaves fushid down), 75 for a restart (an upgrade's switch, a trial giving up), or
// 70 past its deadline (launchd restarts it). A start from an upgrade's `next` runs on trial (compose.ts).
import { existsSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Paths, resolvePaths } from "../core/config/load.ts";
import { countStart, rollbackAtStart } from "../core/config/trial.ts";
import { spawnProcess } from "../core/process/spawn.ts";
import { SocketError, socketListening } from "../core/protocol/socket.ts";
import { type OpenEvent, openRegistry, RegistryError } from "../core/registry/index.ts";
import { SecretsError } from "../core/secrets/file.ts";
import { recordFailedStart } from "../core/upgrade/trial.ts";
import { runAdapterCheck } from "./adapter-check.ts";
import { adapterNames, configuredAdapter, pickAdapter } from "./adapters.ts";
import { readCommit, readVersion } from "./commit.ts";
import { compose, StartRefused } from "./compose.ts";
import { check, checkJson, loadOrReport } from "./config.ts";
import { reportLifecycle } from "./console.ts";
import { BUILT_IN } from "./modules.ts";
import { daemonNotices } from "./notices.ts";
import { EXIT } from "./shutdown.ts";
import { supervisorOf } from "./status.ts";

/** A refused start's exit code; undefined once fushid runs (the shutdown exits the process itself). */
async function run(paths: Paths): Promise<number | undefined> {
  const startedAt = new Date();
  const log = (m: string) => console.error(`fushid: ${m}`);
  const { root, commit } = slotOf();
  // A start on trial that is refused says why in state.json, for the old version's report (f 2′). A config
  // change on trial that this start can't run with goes back, and fushid restarts at once on the old file;
  // not when the refusal is another fushid already running (its socket), which runs the change itself.
  // Another fushid already running (its console socket answers): this start is refused at the socket, and
  // neither counts against a config change on trial nor rolls one back.
  const otherRunning = await socketListening(paths.socketFile).catch(() => false);
  const refused = (why: string, o: { rollback?: boolean } = {}) => {
    recordFailedStart({ home: paths.home, appDir: paths.appDir, root, commit }, "refused", why);
    if (o.rollback !== false && !otherRunning && configRollback(paths, why, log)) return EXIT.restart;
    return refusedStart(why);
  };
  // A config change on trial gets one start: a second, before it confirmed, puts the backup back first.
  try {
    const r = countStart(paths.personaDir, { otherRunning });
    if (r)
      log(
        `config: the ${r.target === "config" ? "config.yaml" : "repos.yaml"} change ${r.id} was rolled back: ${r.reason}`,
      );
  } catch (err) {
    log(`config: counting this start against the change on trial failed: ${(err as Error).message}`);
  }
  const moved = movedHome(paths);
  if (moved) {
    log(moved);
    return refused(moved);
  }
  const notices = daemonNotices();
  const config = loadOrReport(paths, BUILT_IN, notices);
  if (!config) return refused("its config didn't load");
  const version = readVersion(root);
  let db: ReturnType<typeof openRegistry>;
  const opened: OpenEvent[] = [];
  try {
    // A backup before any migration (upgrade walkthrough §2.7), named for the version that migrates.
    db = openRegistry(paths.registryFile, {
      backup: { dir: paths.backupsDir, label: version?.replace(/^dev /, "dev-") ?? "unknown" },
      report: (e) => {
        opened.push(e);
        if (e.kind === "backup") log(`registry backed up before migrating ${e.from} → ${e.to}: ${e.file}`);
        else
          log(
            `registry schema ${e.registry} is newer than this fushid's ${e.code}; running on it, floor ${e.floor}`,
          );
      },
    });
  } catch (err) {
    if (!(err instanceof RegistryError)) throw err;
    log(err.message);
    return refused(`the registry didn't open: ${err.message}`);
  }
  const via = process.env.FUSHI_START_VIA;
  const ms = (name: string) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const confirmMs = ms("FUSHI_TRIAL_CONFIRM_MS");
  const giveUpMs = ms("FUSHI_TRIAL_GIVEUP_MS");
  let fushid: ReturnType<typeof compose>;
  try {
    fushid = compose({
      modules: BUILT_IN,
      paths,
      config,
      db,
      notices,
      startedAt,
      log,
      ...(commit ? { commit } : {}),
      ...(version ? { version } : {}),
      opened,
      slot: {
        root,
        ...(via === "next" || via === "current" ? { via } : {}),
        ...(confirmMs !== undefined ? { confirmMs } : {}),
        ...(giveUpMs !== undefined ? { giveUpMs } : {}),
      },
      shellEnv: true,
      rotateLogs: true,
      checkPrograms: true,
      // The adapter's connection may hold the event loop: exit once what was written is out. An unpromoted
      // trial never exits 0 (the old version must start next), unless the owner shut it down.
      exit: (code) => {
        const c = fushid.exitCode(code);
        process.exitCode = c;
        process.stdout.write("", () => process.stderr.write("", () => process.exit(c)));
      },
    });
  } catch (err) {
    // The configured adapter isn't in the map, or the registry records another one.
    if (!(err instanceof StartRefused)) throw err;
    db.close();
    log(`refusing to start: ${err.message}`);
    return refused(err.message);
  }
  try {
    await fushid.daemon.start();
  } catch (err) {
    db.close();
    if (!(err instanceof SecretsError) && !(err instanceof SocketError)) throw err;
    log(`refusing to start: ${err.message}`);
    return refused(err.message, { rollback: !(err instanceof SocketError) });
  }
  reportLifecycle(fushid.console, fushid.daemon);
  // Any other way out (the event loop drained) on trial: the same rule.
  process.on("exit", (code) => {
    process.exitCode = fushid.exitCode(code);
  });
  for (const a of fushid.daemon.snapshot().adapters) {
    const why = a.missingSecrets.length > 0 ? `waiting for ${a.missingSecrets.join(", ")}` : (a.error ?? "");
    console.log(`fushid: adapter ${a.name}: ${a.connected ? "connected" : `not started (${why})`}`);
  }
  const st = fushid.console.status();
  console.log(
    `fushid: ${st.state} (persona ${paths.persona}${commit ? `, commit ${commit}` : ""}, ${st.supervisor}), console on ${paths.socketFile}`,
  );
  // The console socket holds the event loop open; a signal begins the shutdown, a second one exits.
  process.on("SIGINT", () => fushid.stopper.signal("SIGINT"));
  process.on("SIGTERM", () => fushid.stopper.signal("SIGTERM"));
  return undefined;
}

/**
 * T16 Q1: the runtime home moved from `~/fushi` to `~/.fushi`. Without `FUSHI_HOME`, a missing persona in
 * `~/.fushi` beside one in `~/fushi` means `fushi install` hasn't moved it yet.
 */
export function movedHome(
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string | undefined {
  if (env.FUSHI_HOME) return undefined;
  if (existsSync(paths.personaDir)) return undefined;
  if (!existsSync(join(home, "fushi", "personas"))) return undefined;
  return "the runtime home is now ~/.fushi and ~/fushi hasn't been moved: run `fushi install`, which moves it once";
}

/**
 * A config change on trial (src/core/config/trial.ts) that this start couldn't run with: its backup goes
 * back. True when there was one.
 */
function configRollback(paths: Paths, why: string, log: (m: string) => void): boolean {
  try {
    const r = rollbackAtStart(paths.personaDir, why, { otherRunning: false });
    if (!r) return false;
    log(
      `config: the ${r.target === "config" ? "config.yaml" : "repos.yaml"} change ${r.id} was rolled back: ${r.reason}`,
    );
    return true;
  } catch (err) {
    log(`config: rolling back the change on trial failed: ${(err as Error).message}`);
    return false;
  }
}

/** The folder fushid's code runs from (its slot) and its commit. */
function slotOf(): { root: string; commit: string | undefined } {
  const root = resolve(import.meta.dirname, "..", "..");
  return { root, commit: readCommit(root) };
}

/** A refused start: 78, and under launchd one macOS notification an hour. */
function refusedStart(why: string): number {
  if (process.platform === "darwin" && supervisorOf(process.env) === "launchd") void notifyRefused(why);
  return EXIT.refused;
}

async function notifyRefused(why: string): Promise<void> {
  const stamp = join(tmpdir(), `fushi-start-refused-${process.getuid?.() ?? 0}`);
  try {
    if (Date.now() - statSync(stamp).mtimeMs < 60 * 60_000) return;
  } catch {}
  try {
    writeFileSync(stamp, `${new Date().toISOString()} ${why}\n`);
  } catch {}
  await spawnProcess(
    [
      "/usr/bin/osascript",
      "-e",
      'display notification "FUSHI can\'t start. Run: fushi doctor" with title "FUSHI"',
    ],
    { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs: 10_000, capture: { bytes: 4096 } },
  );
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const paths = resolvePaths();
  if (argv.includes("--adapter-check")) {
    const wait = flag(argv, "--wait");
    const to = flag(argv, "--to");
    // The adapter named, else the configured one, else the map's default.
    const pick = pickAdapter(BUILT_IN, flag(argv, "--adapter") ?? configuredAdapter(paths));
    if (!pick.ok) {
      console.log(`adapter-check: ${pick.reason}`);
      process.exit(2);
    }
    process.exitCode = await runAdapterCheck({
      paths,
      module: pick.module,
      adapters: adapterNames(BUILT_IN),
      showText: argv.includes("--show-text"),
      sendCard: argv.includes("--send-card"),
      ...(to ? { to } : {}),
      ...(wait ? { waitMs: Number(wait) * 1000 } : {}),
      out: (line) => console.log(line),
    });
    // The SDK's connection may hold the event loop; the check is done.
    process.exit();
  } else if (argv.includes("--check")) {
    process.exitCode = argv.includes("--json") ? checkJson(paths, BUILT_IN) : check(paths, BUILT_IN);
  } else {
    let code: number | undefined;
    try {
      code = await run(paths);
    } catch (err) {
      // A trial that throws at start: state.json says so for the old version's report (f 2′).
      const { root, commit } = slotOf();
      recordFailedStart(
        { home: paths.home, appDir: paths.appDir, root, commit },
        "crashed",
        (err as Error).message ?? String(err),
      );
      // A config change on trial goes back (unless another fushid runs it); launchd starts fushid again.
      if (!(await socketListening(paths.socketFile).catch(() => false)))
        configRollback(paths, `it crashed at start: ${(err as Error).message ?? String(err)}`, (m) =>
          console.error(`fushid: ${m}`),
        );
      throw err;
    }
    if (code !== undefined) {
      process.exitCode = code;
      // The notification may still be on its way; exit once it is out, or after 2 s.
      setTimeout(() => process.exit(code), 2_000).unref();
    }
  }
}
