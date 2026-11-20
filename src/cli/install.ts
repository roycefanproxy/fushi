// `fushi install`, `fushi uninstall`, `fushi shutdown` and `fushi restart` (T16, walkthrough
// launchagent.md journeys a, c, h). Install moves an old `~/fushi` runtime home to `~/.fushi` once, then
// writes the LaunchAgent (shown first, asked), loads it, writes the `~/.local/bin/fushi` shim and waits for
// fushid to answer. All of them are idempotent: run twice, the second changes nothing. They work while
// fushid is down; only the shutdown and the waits use the socket.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DaemonStatus } from "../../protocol/v1.ts";
import { Client, Unreachable } from "./client.ts";
import type { Args } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { Exit, tilde } from "./format.ts";
import {
  type FushidProcess,
  fushidProcesses,
  type JobState,
  jobState,
  label,
  pathLine,
  plistFile,
  type Runtime,
  renderPlist,
  renderShim,
  SHIM_MARKER,
  type System,
  shimFile,
} from "./launchd.ts";

function need(ctx: Ctx): { sys: System; rt: Runtime } {
  const sys = ctx.env.system;
  const rt = ctx.env.runtime;
  if (!sys || !rt) throw new Exit(1, "This fushi can't manage the LaunchAgent.");
  return { sys, rt };
}

/** fushid's status on a socket, or undefined when nothing answers there. */
export async function probe(socketPath: string, version: string): Promise<DaemonStatus | undefined> {
  let c: Client | undefined;
  try {
    c = await Client.open({
      socketPath,
      clientVersion: version,
      helloTimeoutMs: 2_000,
      responseTimeoutMs: 5_000,
      retryWindowMs: 0,
    });
    return await c.request("daemon.status", {}, { retryUnavailable: false });
  } catch {
    // Not running, a stale socket, or an older fushid without the method: nothing usable answers.
    return undefined;
  } finally {
    c?.close();
  }
}

/** `daemon.shutdown` on `socketPath`, then waits until nothing answers there (≤ 25 s). */
async function shutdownAt(
  socketPath: string,
  version: string,
  sys: System,
  restart = false,
): Promise<string | undefined> {
  let c: Client | undefined;
  let deadline: string | undefined;
  try {
    c = await Client.open({
      socketPath,
      clientVersion: version,
      helloTimeoutMs: 2_000,
      responseTimeoutMs: 5_000,
      retryWindowMs: 0,
    });
    deadline = (
      await c.request("daemon.shutdown", restart ? { restart: true } : {}, { retryUnavailable: false })
    ).deadline;
  } catch (err) {
    if (err instanceof Unreachable) return undefined;
    throw err;
  } finally {
    c?.close();
  }
  for (let i = 0; i < 100; i++) {
    if (!(await probe(socketPath, version))) return deadline;
    await sys.sleep(250);
  }
  throw new Exit(1, "fushid accepted the shutdown but still answers after 25 s; see fushi status.");
}

async function waitUp(
  socketPath: string,
  version: string,
  sys: System,
  ms: number,
  after?: string,
): Promise<DaemonStatus | undefined> {
  for (let waited = 0; waited <= ms; waited += 500) {
    const st = await probe(socketPath, version);
    if (st && st.state !== "shutting_down" && (after === undefined || st.startedAt !== after)) return st;
    await sys.sleep(500);
  }
  return undefined;
}

/**
 * Whether a fushid answers on `socketPath`, and its status when it speaks this version's `daemon.status`.
 * An older fushid answers hello but its status lacks fields this one requires: still running.
 */
export async function answer(
  socketPath: string,
  version: string,
): Promise<{ status?: DaemonStatus } | undefined> {
  let c: Client | undefined;
  try {
    c = await Client.open({
      socketPath,
      clientVersion: version,
      helloTimeoutMs: 2_000,
      responseTimeoutMs: 5_000,
      retryWindowMs: 0,
    });
  } catch (err) {
    // A socket nobody listens on, or none: nothing runs there. Any other answer (another protocol
    // version, a slow hello) is a fushid.
    if (err instanceof Unreachable && (err.reason === "not_running" || err.reason === "stale"))
      return undefined;
    return {};
  }
  try {
    return { status: await c.request("daemon.status", {}, { retryUnavailable: false }) };
  } catch {
    return {};
  } finally {
    c.close();
  }
}

/** A fushid that isn't launchd's job: found on a socket, in the process list, or both. */
interface Other {
  pid?: number;
  socket?: string;
  where: string;
}

const STOP_WAIT_MS = 25_000;

/**
 * Every fushid of this persona that isn't the LaunchAgent's own process: whatever answers on the old
 * (`~/fushi`) or the current socket, and every FUSHI `daemon/main` process of this user.
 */
async function othersRunning(
  sys: System,
  sockets: readonly string[],
  job: JobState,
  version: string,
): Promise<Other[]> {
  const others: Other[] = [];
  const procs: FushidProcess[] = await fushidProcesses(sys);
  for (const socket of sockets) {
    const a = await answer(socket, version);
    if (!a) continue;
    const pid = a.status?.pid;
    if (a.status?.supervisor === "launchd" && pid !== undefined && pid === job.pid) continue;
    const p = procs.find((x) => x.pid === pid);
    others.push({ ...(pid ? { pid } : {}), socket, where: tilde(p?.root ?? socket) });
  }
  for (const p of procs) {
    if (p.pid === job.pid || others.some((o) => o.pid === p.pid)) continue;
    // A socket that answered without a status (an older fushid) is this process when only one is left.
    const unnamed = others.find((o) => o.pid === undefined);
    if (unnamed) {
      unnamed.pid = p.pid;
      unnamed.where = tilde(p.root);
    } else others.push({ pid: p.pid, where: tilde(p.root) });
  }
  return others;
}

const named = (others: readonly Other[]) =>
  others.map((o) => `${o.pid ? `pid ${o.pid}` : "a fushid"} (${o.where})`).join(", ");

/**
 * `--take-over`: each one shut down cleanly (`daemon.shutdown`, or SIGTERM for a fushid without it), then
 * waited for until its process and its socket are gone. Throws, with nothing moved or loaded, when one
 * is still there after 25 s or can't be reached at all.
 */
async function stopOthers(ctx: Ctx, sys: System, others: readonly Other[]): Promise<void> {
  const version = ctx.env.version;
  for (const o of others) {
    let accepted = false;
    if (o.socket) {
      let c: Client | undefined;
      try {
        c = await Client.open({
          socketPath: o.socket,
          clientVersion: version,
          helloTimeoutMs: 2_000,
          responseTimeoutMs: 5_000,
          retryWindowMs: 0,
        });
        await c.request("daemon.shutdown", {}, { retryUnavailable: false });
        accepted = true;
      } catch {
        // Gone already, or an older fushid without `daemon.shutdown` (`unavailable`): SIGTERM below.
      } finally {
        c?.close();
      }
    }
    if (!accepted) {
      // An older fushid has no `daemon.shutdown`; SIGTERM is its clean shutdown.
      if (o.pid === undefined)
        throw new Exit(
          1,
          `A fushid answers on ${tilde(o.socket ?? "?")} but neither takes a shutdown nor shows up as a process. Nothing moved, nothing loaded: stop it by hand, then run fushi install again.`,
        );
      sys.kill(o.pid, "SIGTERM");
    }
    ctx.io.out(`Shutting down ${named([o])}${accepted ? "" : " with SIGTERM"}…`);
  }
  for (let waited = 0; ; waited += 250) {
    const left: Other[] = [];
    for (const o of others) {
      const procUp = o.pid !== undefined && sys.alive(o.pid);
      const sockUp = o.socket !== undefined && (await answer(o.socket, version)) !== undefined;
      if (procUp || sockUp) left.push(o);
    }
    if (left.length === 0) return;
    if (waited >= STOP_WAIT_MS)
      throw new Exit(
        1,
        `Still running after ${STOP_WAIT_MS / 1000} s: ${named(left)}. Nothing moved, nothing loaded: stop it by hand${left[0]?.pid ? ` (kill ${left[0].pid})` : ""}, then run fushi install again.`,
      );
    await sys.sleep(250);
  }
}

/** After a `bootout`: until `launchctl print` no longer finds the job (its process may take ExitTimeOut). */
async function waitUnloaded(sys: System, persona: string): Promise<boolean> {
  for (let waited = 0; waited <= STOP_WAIT_MS; waited += 250) {
    if (!(await jobState(sys, persona)).loaded) return true;
    await sys.sleep(250);
  }
  return false;
}

/** `launchctl bootstrap`, retried: right after a bootout it can fail with 5 (I/O error) while launchd tears down. */
async function bootstrap(sys: System, persona: string, file: string): Promise<void> {
  const domain = `gui/${sys.uid}`;
  let last = "";
  for (let attempt = 1; attempt <= 5; attempt++) {
    const boot = await sys.run(["launchctl", "bootstrap", domain, file]);
    if (boot.code === 0 && (await jobState(sys, persona)).loaded) return;
    last = (boot.stderr || boot.stdout).trim() || `exit ${boot.code}`;
    await sys.sleep(1000 * attempt);
  }
  throw new Exit(
    1,
    `launchctl bootstrap failed 5 times: ${last}`,
    `fushid is NOT loaded now. Load it with: launchctl bootstrap ${domain} ${file} (or run fushi install again).`,
  );
}

async function confirm(ctx: Ctx, question: string, yes: boolean): Promise<void> {
  if (yes) return;
  if (!ctx.io.interactive) throw new Exit(2, `${question} Not asked without a terminal: pass --yes.`);
  const answer = (await ctx.io.ask(`${question} [y/N] `))?.trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") throw new Exit(1, "Nothing done.");
}

// ---- The move of ~/fushi to ~/.fushi (Q1) ----

export interface Moved {
  moved: string[];
  /** Config files that still name the old folder (never rewritten). */
  mentions: string[];
}

/**
 * Moves every entry of `from` into `to`, once: refuses before moving anything when `to` already holds an
 * entry of the same name; checks the registry opens; removes `from` once empty. Undefined: nothing to move.
 */
export function moveHome(from: string, to: string, registryName: string): Moved | undefined {
  if (!existsSync(from) || lstatSync(from).isSymbolicLink()) return undefined;
  if (existsSync(to) && realpathSync(to) === realpathSync(from)) return undefined;
  const entries = readdirSync(from).sort();
  if (entries.length === 0) {
    rmdirSync(from);
    return undefined;
  }
  const clash = entries.filter((e) => existsSync(join(to, e)));
  if (clash.length > 0)
    throw new Exit(
      1,
      `Both ${tilde(from)} and ${tilde(to)} have ${clash.join(", ")}: nothing moved. Merge them by hand, then run fushi install again.`,
    );
  const registry = join(from, "registry", registryName);
  const before = existsSync(registry) ? statSync(registry).size : undefined;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  chmodSync(to, 0o700);
  for (const e of entries) renameSync(join(from, e), join(to, e));
  // The socket of the fushid that was stopped is stale.
  rmSync(join(to, "run", "fushid.sock"), { force: true });
  if (before !== undefined) {
    const moved = join(to, "registry", registryName);
    if (!existsSync(moved) || statSync(moved).size !== before)
      throw new Exit(
        1,
        `The registry at ${tilde(moved)} doesn't match what was moved; check it before starting.`,
      );
    const db = new DatabaseSync(moved, { readOnly: true });
    try {
      const r = db.prepare("PRAGMA quick_check").get() as Record<string, unknown>;
      if (Object.values(r)[0] !== "ok")
        throw new Exit(1, `The moved registry fails its check: ${tilde(moved)}.`);
    } finally {
      db.close();
    }
  }
  if (readdirSync(from).length === 0) rmdirSync(from);
  const mentions: string[] = [];
  const old = [`~/fushi/`, `${from}/`];
  const scan = (file: string) => {
    try {
      const text = readFileSync(file, "utf8");
      if (old.some((o) => text.includes(o))) mentions.push(file);
    } catch {}
  };
  scan(join(to, "repos.yaml"));
  try {
    for (const p of readdirSync(join(to, "personas")))
      for (const f of ["acl.yaml", "config.yaml", "people.yaml"]) scan(join(to, "personas", p, f));
  } catch {}
  return { moved: entries, mentions };
}

// ---- install / uninstall ----

export async function install(ctx: Ctx, a: Args): Promise<number> {
  const { sys, rt } = need(ctx);
  const io = ctx.io;
  const yes = a.flags.has("--yes");
  if (sys.platform !== "darwin") throw new Exit(1, "The LaunchAgent is for macOS; nothing done.");
  const version = ctx.env.version;

  // 1. Any fushid besides the LaunchAgent's own, on the old home's socket, the current one or in the
  // process list: refused, or with --take-over shut down and waited for. Before anything moves or loads.
  const old = join(sys.home, "fushi");
  const job0 = await jobState(sys, rt.persona);
  const sockets = [...new Set([...(rt.override ? [] : [join(old, "run", "fushid.sock")]), rt.socketFile])];
  const others = await othersRunning(sys, sockets, job0, version);
  if (others.length > 0) {
    if (!a.flags.has("--take-over"))
      throw new Exit(
        1,
        `fushid runs outside launchd: ${named(others)}. Stop it (Ctrl+C), or pass --take-over to shut it down cleanly first. Nothing moved, nothing loaded.`,
      );
    await stopOthers(ctx, sys, others);
  }

  // 2. The old runtime home, once (never with FUSHI_HOME).
  if (!rt.override && existsSync(join(old, "personas"))) {
    await confirm(ctx, `Move ${tilde(old)} to ${tilde(rt.home)} (the new runtime home)?`, yes);
    const m = moveHome(old, rt.home, `${rt.persona}.sqlite`);
    if (m) {
      io.out(`Moved ${tilde(old)} to ${tilde(rt.home)}: ${m.moved.join(", ")}.`);
      io.out(
        "Idle sessions start fresh after the move (their transcripts are keyed by folder); the registry, memory and topics are unchanged.",
      );
      for (const f of m.mentions) io.out(`Still names ~/fushi: ${tilde(f)} (edit it to ~/.fushi).`);
    }
  }

  // 3. The live code: a deploy makes it.
  const current = join(rt.home, "app", "current");
  if (!existsSync(join(current, "src", "daemon", "main.ts")))
    throw new Exit(1, `No live code at ${tilde(current)}: run tools/deploy-live.sh <tag> first.`);

  const job = await jobState(sys, rt.persona);

  // 4. The plist and the shim: unchanged and loaded means nothing to do.
  const plist = renderPlist({
    persona: rt.persona,
    node: sys.node,
    fushiHome: rt.home,
    ...(rt.override ? { fushiHomeOverride: rt.override } : {}),
  });
  const file = plistFile(sys.home, rt.persona);
  const shim = shimFile(sys.home);
  const shimText = renderShim(sys.node, rt.home);
  const samePlist = existsSync(file) && readFileSync(file, "utf8") === plist;
  const sameShim = existsSync(shim) && readFileSync(shim, "utf8") === shimText;
  if (samePlist && sameShim && job.loaded) {
    io.out(`Already installed: ${label(rt.persona)}${job.pid ? `, pid ${job.pid}` : ", not running"}.`);
    pathHint(ctx, sys);
    return 0;
  }
  io.out(`${tilde(file)}${existsSync(file) && !samePlist ? " (replacing the one there)" : ""}:`);
  for (const l of plist.trimEnd().split("\n")) io.out(`  ${l}`);
  io.out(`Shim ${tilde(shim)}: runs ${tilde(join(current, "src", "cli", "main.ts"))}.`);
  await confirm(ctx, "Write it and load it?", yes);

  mkdirSync(join(rt.home, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, plist, { mode: 0o644 });
  renameSync(tmp, file);
  const lint = await sys.run(["plutil", "-lint", file]);
  if (lint.code !== 0) throw new Exit(1, `plutil refused the plist: ${(lint.stdout || lint.stderr).trim()}`);
  const domain = `gui/${sys.uid}`;
  if (job.loaded) {
    // A changed plist: unload (a clean shutdown by SIGTERM), wait until launchd has let go of the job
    // (a bootstrap during its teardown fails with 5: Input/output error), then load the new one.
    const out = await sys.run(["launchctl", "bootout", `${domain}/${label(rt.persona)}`]);
    if (!(await waitUnloaded(sys, rt.persona)))
      throw new Exit(
        1,
        `launchctl bootout didn't unload ${label(rt.persona)} within ${STOP_WAIT_MS / 1000} s${out.code !== 0 ? `: ${out.stderr.trim()}` : ""}. The old plist is replaced; run fushi install again.`,
      );
  }
  await sys.run(["launchctl", "enable", `${domain}/${label(rt.persona)}`]);
  await bootstrap(sys, rt.persona, file);
  if (!sameShim) writeShim(shim, shimText);
  const st = await waitUp(rt.socketFile, version, sys, ctx.env.waitMs ?? 60_000);
  io.out(
    st
      ? `Installed: fushid ${st.serverVersion}${st.commit ? ` ${st.commit}` : ""}, pid ${st.pid}, ${st.state}.`
      : `Installed ${label(rt.persona)}, but fushid didn't answer within a minute: see fushi status and ${tilde(join(rt.home, "logs"))}.`,
  );
  pathHint(ctx, sys);
  return st ? 0 : 1;
}

function writeShim(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, file);
}

function pathHint(ctx: Ctx, sys: System): void {
  const bin = join(sys.home, ".local", "bin");
  const onPath = (sys.env.PATH ?? "").split(":").some((p) => p === bin || p === "~/.local/bin");
  if (!onPath) ctx.io.out(`~/.local/bin isn't on your PATH; add it with: ${pathLine(sys.env.SHELL)}`);
}

export async function uninstall(ctx: Ctx, a: Args): Promise<number> {
  const { sys, rt } = need(ctx);
  const file = plistFile(sys.home, rt.persona);
  const shim = shimFile(sys.home);
  const job = await jobState(sys, rt.persona);
  const ours = existsSync(shim) && readFileSync(shim, "utf8").includes(SHIM_MARKER);
  if (!job.loaded && !existsSync(file) && !ours) {
    ctx.io.out("Not installed.");
    return 0;
  }
  const what = [
    job.loaded ? `unload ${label(rt.persona)} (a clean shutdown)` : undefined,
    existsSync(file) ? `remove ${tilde(file)}` : undefined,
    ours ? `remove ${tilde(shim)}` : undefined,
  ].filter((x) => x !== undefined);
  ctx.io.out(`This will ${what.join(", ")}. ${tilde(rt.home)} stays (registry, code, logs, backups).`);
  await confirm(ctx, "Go ahead?", a.flags.has("--yes"));
  if (job.loaded) {
    const out = await sys.run(["launchctl", "bootout", `gui/${sys.uid}/${label(rt.persona)}`]);
    if (!(await waitUnloaded(sys, rt.persona)))
      throw new Exit(1, `launchctl bootout failed: ${(out.stderr || out.stdout).trim() || "still loaded"}`);
  }
  rmSync(file, { force: true });
  if (ours) rmSync(shim, { force: true });
  ctx.io.out("Uninstalled. fushid no longer starts at login.");
  return 0;
}

// ---- shutdown / restart ----

export async function shutdown(ctx: Ctx, restart = false): Promise<number> {
  const { sys, rt } = need(ctx);
  const before = await probe(rt.socketFile, ctx.env.version);
  if (!before) {
    ctx.io.out("fushid isn't running.");
    return restart ? 1 : 0;
  }
  await shutdownAt(rt.socketFile, ctx.env.version, sys, restart);
  if (restart) {
    // Exit 75: launchd starts it again at once (the launcher runs `app/next` if a switch wrote one).
    ctx.io.out(`Shut down for a restart (pid ${before.pid}); launchd starts it again.`);
    return 0;
  }
  const job = await jobState(sys, rt.persona);
  if (job.loaded && !(await exited(sys, rt.persona)))
    throw new Exit(
      1,
      "fushid stopped answering but its process is still running after 30 s; see fushi status.",
    );
  ctx.io.out(
    `Shut down (pid ${before.pid}).${job.loaded ? " launchd leaves it down: fushi restart, or the next login, starts it." : ""}`,
  );
  return 0;
}

/**
 * Waits until launchd's job has no process. The console socket closes before fushid's process exits, and a
 * kickstart while the old process still runs is a no-op: the exit (0) that follows then leaves it down.
 */
async function exited(sys: System, persona: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    if ((await jobState(sys, persona)).pid === undefined) return true;
    await sys.sleep(250);
  }
  return false;
}

export async function restart(ctx: Ctx): Promise<number> {
  const { sys, rt } = need(ctx);
  const job = await jobState(sys, rt.persona);
  if (!job.loaded)
    throw new Exit(1, "fushid isn't installed as a LaunchAgent: restart it by hand, or run fushi install.");
  const before = await probe(rt.socketFile, ctx.env.version);
  let gone = true;
  if (before) {
    await shutdownAt(rt.socketFile, ctx.env.version, sys);
    gone = await exited(sys, rt.persona);
  }
  // Within the plist's ThrottleInterval (30 s after the last launch) a kickstart blocks until it ends, then starts
  // the job. `-k` only for a process still there after the 30 s wait (a plain kickstart would leave it).
  const k = await sys.run([
    "launchctl",
    "kickstart",
    ...(gone ? [] : ["-k"]),
    `gui/${sys.uid}/${label(rt.persona)}`,
  ]);
  if (k.code !== 0)
    throw new Exit(
      1,
      `launchctl kickstart failed (exit ${k.code ?? "none: timed out or killed"}): ${(k.stderr || k.stdout).trim()}`,
    );
  const st = await waitUp(rt.socketFile, ctx.env.version, sys, ctx.env.waitMs ?? 60_000, before?.startedAt);
  if (!st) throw new Exit(1, "fushid didn't answer within a minute after the restart: see fushi status.");
  ctx.io.out(`Restarted: pid ${st.pid}${st.commit ? `, commit ${st.commit}` : ""}, ${st.state}.`);
  return 0;
}
