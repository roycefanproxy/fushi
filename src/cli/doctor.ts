// `fushi doctor` limited to M0 checks (T15, walkthrough journey h): the local permission checks of the
// secrets file and the socket folder (`lstat`s, the only files the command looks at), then whether fushid
// answers `hello`, what `daemon.status` says, whether the pack tools' hosts answer (fushid's own check) and
// whether the programs those tools run changed lately or are outside a pack's expected versions.
// It sends no idempotency key: it changes nothing. The full External-stage self-check comes later.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DaemonStatus, ProgramCheck, ToolHostCheck } from "../../protocol/v1.ts";
import { resolvePaths } from "../core/config/load.ts";
import { versionProblems } from "../core/config/migrate.ts";
import { changeWords, recentChange } from "../core/manifests/versions.ts";
import { visibleName } from "../core/packs/visible.ts";
import { checkSocketDir, checkSocketFile } from "../core/protocol/socketdir.ts";
import { checkSecretsPermissions } from "../core/secrets/file.ts";
import { linkTarget, unreportedState } from "../core/upgrade/files.ts";
import { Client, Unreachable } from "./client.ts";
import { type CliPaths, type Env, unreachableLine } from "./context.ts";
import { plural, stoppedByWords, tilde, when } from "./format.ts";
import {
  exitMeaning,
  fushidProcesses,
  jobState,
  label,
  pathLine,
  plistFile,
  renderPlist,
} from "./launchd.ts";

export type Level = "ok" | "warn" | "FAIL";

export interface CheckResult {
  name: string;
  level: Level;
  detail: string;
}

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const modeOf = (path: string) => (lstatSync(path).mode & 0o777).toString(8);

/** Check 1: a loose folder or file FAILs; a file that doesn't exist yet (a limited start) warns. */
export function secretsCheck(paths: Pick<CliPaths, "secretsDir" | "secretsFile">): CheckResult {
  const name = "secrets permissions";
  const { secretsDir: dir, secretsFile: file } = paths;
  if (!exists(file)) {
    const dirProblems = exists(dir)
      ? checkSecretsPermissions(dir, file).filter((p) => !p.includes(file))
      : [];
    if (dirProblems.length > 0) return { name, level: "FAIL", detail: dirProblems.join("; ") };
    return { name, level: "warn", detail: `${tilde(file)} doesn't exist yet (limited start)` };
  }
  const problems = checkSecretsPermissions(dir, file);
  if (problems.length > 0) return { name, level: "FAIL", detail: problems.join("; ") };
  return {
    name,
    level: "ok",
    detail: `${tilde(dir)} is ${modeOf(dir)}, ${basename(file)} is ${modeOf(file)}`,
  };
}

/** Check 2: the socket folder looser than 0700 or not the owner's, or the socket looser than 0600. */
export function socketCheck(paths: Pick<CliPaths, "runDir" | "socketFile">): CheckResult {
  const name = "socket permissions";
  const { runDir: dir, socketFile: sock } = paths;
  if (!exists(dir))
    return { name, level: "FAIL", detail: `${tilde(dir)} doesn't exist (fushid never started)` };
  const problems = [...checkSocketDir(dir), ...checkSocketFile(sock)];
  if (problems.length > 0) return { name, level: "FAIL", detail: problems.join("; ") };
  const socket = exists(sock) ? `${basename(sock)} is ${modeOf(sock)}` : `no ${basename(sock)}`;
  return { name, level: "ok", detail: `${tilde(dir)} is ${modeOf(dir)}, ${socket}` };
}

/** Check 4: warnings only. */
export function stateCheck(st: DaemonStatus, now: Date): CheckResult[] {
  const name = "daemon state";
  const warns: string[] = [];
  /** Lines that need no action but say a choice the config made. */
  const infos: string[] = [];
  if (st.limited) {
    const missing = st.adapters.flatMap((a) => a.missingSecrets);
    warns.push(
      `limited start: missing ${missing.join(", ")}. Run: fushi secret set ${missing[0] ?? "<NAME>"}`,
    );
  }
  if (st.stopped) {
    const since = st.stoppedAt ? ` since ${when(st.stoppedAt, now)}` : "";
    const away =
      st.arrivedWhileStopped > 0
        ? `; ${plural(st.arrivedWhileStopped, "message")} arrived (pick them in the DM)`
        : "";
    warns.push(`stopped${since}${stoppedByWords(st.stoppedBy)}${away}. fushi start to start`);
  }
  for (const a of st.adapters) {
    if (a.connected || a.missingSecrets.length > 0) continue;
    warns.push(`${a.name} not connected${a.error ? `: ${a.error}` : ""}`);
  }
  if (st.approvalsPending > 0)
    warns.push(`${plural(st.approvalsPending, "approval")} waiting (fushi approvals)`);
  // The loader's reason can quote the pack: written out on one line, as `fushi status` prints it.
  for (const p of st.packsRefused ?? [])
    warns.push(`pack ${visibleName(p.name)} refused: ${visibleName(p.reason)}`);
  // Safeguards §5: groups and marked conversations have no web while the researcher isn't offered.
  if (st.research && !st.research.offered)
    warns.push(
      `web research not offered: ${st.research.missing ?? "a setting is missing"} (config.yaml \`research.enabled\`, \`company.domains\`, or \`research.internalNetwork: false\` with no internal network)`,
    );
  if (st.research?.offered && st.research.note) infos.push(`web research ${st.research.note}`);
  for (const r of st.configRenamed ?? [])
    warns.push(
      `config.yaml uses \`${r.old}\`, the old name of \`${r.now}\` (read as it): \`fushi config migrate\` renames it, with a backup to put back before going back to an older release`,
    );
  // Safeguards §4: the owner's taint per pack tool (`sessions.taint`). The hash is what a `clean` pins.
  for (const a of st.taint?.active ?? [])
    infos.push(
      `taint override ${a.key}: ${a.mode} (${a.dataClass}${a.mode === "clean" ? ", owner sessions only" : ", every session"}; hash ${a.hash})`,
    );
  for (const p of st.taint?.problems ?? []) warns.push(`taint override ${p.key} not in force: ${p.detail}`);
  const info = infos.map((detail) => ({ name, level: "ok" as const, detail }));
  if (warns.length === 0) return [{ name, level: "ok", detail: st.state }, ...info];
  return [...warns.map((detail) => ({ name, level: "warn" as const, detail })), ...info];
}

/** Repo clones (repo-clones.md §2.8): each clone's state and age; a `code` entry left `read`, and why. */
export async function repoChecks(client: Pick<Client, "request">, now: Date): Promise<CheckResult[]> {
  try {
    return repoRows((await client.request("repos.list", {})).repos, now);
  } catch {
    // An older fushid, or none with clones: no rows.
    return [];
  }
}

interface RepoRow {
  id: string;
  registered: boolean;
  state: string;
  detail?: string | undefined;
  lastFetchOkAt?: string | undefined;
  lastFetchError?: string | undefined;
  readOnly?: string | undefined;
}

export function repoRows(repos: readonly RepoRow[], now: Date): CheckResult[] {
  const name = "repo clones";
  const out: CheckResult[] = [];
  for (const r of repos) {
    const age = r.lastFetchOkAt ? `fetched ${when(r.lastFetchOkAt, now)}` : "never fetched";
    let row: CheckResult;
    if (r.state === "legacy")
      row = { name, level: "warn", detail: `${r.id}: reads your checkout (no remote)` };
    else if (!r.registered)
      row = { name, level: "warn", detail: `${r.id}: a clone not in repos.yaml (/fushi repos)` };
    else if (r.state === "ready")
      row = r.lastFetchError
        ? { name, level: "warn", detail: `${r.id}: ready, ${age}; fetching fails: ${r.lastFetchError}` }
        : { name, level: "ok", detail: `${r.id}: ready, ${age}` };
    else if (r.state === "failed")
      row = {
        name,
        level: "warn",
        detail: `${r.id}: the clone failed: ${r.lastFetchError ?? "?"} (fushi repos fetch ${r.id})`,
      };
    else row = { name, level: "warn", detail: `${r.id}: ${r.state}${r.detail ? ` (${r.detail})` : ""}` };
    out.push(row);
    if (r.readOnly) out.push({ name, level: "warn", detail: `${r.id} stays read-only: ${r.readOnly}` });
  }
  return out;
}

/**
 * Tool hosts (owner decision 2026-11-30): whether the hosts the loaded pack tools declare answer from this
 * machine now, fushid's own check (`daemon.hostCheck`). Nothing from an older fushid, or with no host to try.
 */
export async function toolHostChecks(client: Pick<Client, "request">): Promise<CheckResult[]> {
  try {
    return toolHostRows(await client.request("daemon.hostCheck", {}, { retryUnavailable: false }));
  } catch {
    return [];
  }
}

/** Names shown in a tool-hosts line. */
const HOSTS_SHOWN = 5;

/** `tool hosts: N of M reachable`: warn when none is, naming what didn't answer. */
export function toolHostRows(c: Pick<ToolHostCheck, "hosts">): CheckResult[] {
  const name = "tool hosts";
  const m = c.hosts.length;
  if (m === 0) return [];
  const down = c.hosts.filter((h) => !h.reachable).map((h) => h.host);
  const n = m - down.length;
  const shown =
    down.length > HOSTS_SHOWN
      ? `${down.slice(0, HOSTS_SHOWN).join(", ")} and ${down.length - HOSTS_SHOWN} more`
      : down.join(", ");
  if (n === 0)
    return [
      {
        name,
        level: "warn",
        detail: `0 of ${m} reachable (${shown}): the network or a VPN may be down`,
      },
    ];
  return [
    {
      name,
      level: "ok",
      detail: `${n} of ${m} reachable${down.length > 0 ? `; not reachable: ${shown}` : ""}`,
    },
  ];
}

/**
 * CLI version drift (owner decision 2026-12-01): fushid checks the programs the loaded pack tools run now
 * (`daemon.programCheck`: each probe up to 5 s, four at a time). When that fails, the last check
 * (`daemon.status`'s `programs`); nothing from an older fushid.
 */
export async function programChecks(
  client: Pick<Client, "request">,
  now: Date,
  last?: Pick<ProgramCheck, "programs">,
): Promise<CheckResult[]> {
  try {
    const c = await client.request(
      "daemon.programCheck",
      {},
      { retryUnavailable: false, timeoutMs: 120_000 },
    );
    return programRows(c, now);
  } catch {
    return last ? programRows(last, now) : [];
  }
}

/** Tools named in a programs line. */
const TOOLS_SHOWN = 4;

/**
 * One ok line with each program's version; a warning for a change in the last week ("<program> changed
 * from X to Y since <date>: check its tools"), a version outside a pack's expected range, a range that
 * can't be checked, and a program not found.
 */
export function programRows(c: Pick<ProgramCheck, "programs">, now: Date): CheckResult[] {
  const name = "programs";
  if (c.programs.length === 0) return [];
  const out: CheckResult[] = [];
  const warn = (detail: string) => out.push({ name, level: "warn", detail });
  for (const p of c.programs) {
    const tools =
      p.tools.length > TOOLS_SHOWN
        ? `${p.tools.slice(0, TOOLS_SHOWN).join(", ")} and ${p.tools.length - TOOLS_SHOWN} more`
        : p.tools.join(", ");
    if (p.problem) {
      warn(`${p.program}: ${p.problem}; its tools fail (${tools})`);
      continue;
    }
    if (p.change && recentChange(p.change.at, now))
      warn(
        `${p.program} changed ${changeWords(p.change)} since ${when(p.change.at, now)}: check its tools (${tools})`,
      );
    for (const e of p.expected ?? []) {
      if (e.inRange === false)
        warn(
          `${p.program} ${p.version} is outside what pack ${e.pack} expects (${e.range}): check its tools (${tools})`,
        );
      else if (e.inRange === undefined)
        warn(
          `${p.program}: its version can't be read${p.versionError ? ` (${p.versionError})` : ""}, so pack ${e.pack}'s range ${e.range} can't be checked`,
        );
    }
  }
  const versions = c.programs.map((p) =>
    p.problem ? `${p.program} (${p.problem})` : `${p.program} ${p.version ?? "(version unknown)"}`,
  );
  out.unshift({ name, level: "ok", detail: versions.join(", ") });
  return out;
}

/**
 * Tool health (owner decision 2026-12-10): a warning for each tool out of service, in FUSHI's words (what
 * likely blocked it, the pack fix); one ok line counting the rest, naming the tools FUSHI can't diagnose (no
 * check, not re-runnable, and calls not watched).
 */
export function toolHealthRows(rows: NonNullable<DaemonStatus["toolHealth"]>): CheckResult[] {
  const name = "tool health";
  if (rows.length === 0) return [];
  const out: CheckResult[] = [];
  for (const r of rows)
    if (r.state === "setup" || r.state === "failing")
      out.push({ name, level: "warn", detail: `${r.tool}: ${r.words}` });
  const working = rows.filter((r) => r.state === "working").length;
  const unknown = rows.filter((r) => r.state === "unknown").length;
  const blind = rows.filter((r) => !r.diagnosable).map((r) => r.tool);
  out.unshift({
    name,
    level: "ok",
    detail: `${working} working, ${unknown} not checked yet, ${out.length} out of service${
      blind.length > 0
        ? `; FUSHI can't diagnose ${blind.slice(0, TOOLS_SHOWN).join(", ")}${blind.length > TOOLS_SHOWN ? ` and ${blind.length - TOOLS_SHOWN} more` : ""} (no check, not re-runnable, and its calls aren't watched: a \`check\` in the pack, or \`toolHealth.captureCalls\` on, lets it)`
        : ""
    }`,
  });
  return out;
}

/** A warning when calls that should have had their own log reader ran without it (it didn't attach). */
export function toolCaptureRows(c: NonNullable<DaemonStatus["toolCapture"]>): CheckResult[] {
  if (c.missed === 0) return [];
  return [
    {
      name: "tool health",
      level: "warn",
      detail: `${c.missed} call${c.missed === 1 ? "" : "s"} of tools FUSHI can't otherwise diagnose ran without their log reader since fushid started${c.lastMiss ? ` (last: ${c.lastMiss.why})` : ""}; their failures reach sessions as the tools wrote them`,
    },
  ];
}

export interface DoctorReport {
  checks: CheckResult[];
  summary?: string;
}

/** T16: the LaunchAgent, the live code and the shim (macOS only; none without a System). */
export async function launchdChecks(env: Env): Promise<CheckResult[]> {
  const sys = env.system;
  const rt = env.runtime;
  if (!sys || !rt || sys.platform !== "darwin") return [];
  const name = "LaunchAgent";
  const file = plistFile(sys.home, rt.persona);
  const job = await jobState(sys, rt.persona);
  // Two fushids are two clients on the chat connection: every message handled twice, or by the wrong one.
  const procs = await fushidProcesses(sys);
  const extra = job.pid !== undefined ? procs.filter((p) => p.pid !== job.pid) : procs.slice(1);
  const second: CheckResult[] = extra.map((p) => ({
    name: "second fushid",
    level: "FAIL",
    detail: `pid ${p.pid} runs from ${tilde(p.root)} besides ${job.pid !== undefined ? `launchd's pid ${job.pid}` : `pid ${procs[0]?.pid}`}: stop it (kill ${p.pid})`,
  }));
  if (!existsSync(file) && !job.loaded)
    return [
      { name, level: "warn", detail: "not installed: fushid won't start at login (fushi install)" },
      ...second,
    ];
  const out: CheckResult[] = [...second];
  const want = renderPlist({
    persona: rt.persona,
    node: sys.node,
    fushiHome: rt.home,
    ...(rt.override ? { fushiHomeOverride: rt.override } : {}),
  });
  const same = existsSync(file) && readFileSync(file, "utf8") === want;
  out.push(
    same && job.loaded
      ? { name, level: "ok", detail: `${label(rt.persona)} loaded${job.pid ? `, pid ${job.pid}` : ""}` }
      : {
          name,
          level: "warn",
          detail: `${!same ? "differs from what fushi install writes" : "not loaded"}: run fushi install`,
        },
  );
  out.push(...lastExitCheck(job.lastExit, rt.home));
  const current = join(rt.home, "app", "current", "src", "daemon", "main.ts");
  out.push(
    existsSync(current)
      ? { name: "live code", level: "ok", detail: tilde(join(rt.home, "app", "current")) }
      : {
          name: "live code",
          level: "FAIL",
          detail: `nothing at ${tilde(current)}: tools/deploy-live.sh <tag>`,
        },
  );
  out.push(...upgradeChecks(rt.home));
  const bin = join(sys.home, ".local", "bin");
  if (!(sys.env.PATH ?? "").split(":").includes(bin))
    out.push({
      name: "shim",
      level: "warn",
      detail: `~/.local/bin isn't on PATH: ${pathLine(sys.env.SHELL)}`,
    });
  return out;
}

/**
 * The LaunchAgent's last exit, by its meaning: nothing for a clean 0, ok for 75 (a restart someone asked
 * for: an upgrade's switch exits 75 every time), warn for the rest (70, 78, 130, a crash).
 */
export function lastExitCheck(code: number | undefined, home: string): CheckResult[] {
  if (code === undefined || code === 0) return [];
  const m = exitMeaning(code);
  return [
    {
      name: "LaunchAgent",
      level: m.fault ? "warn" : "ok",
      detail: `last exit ${code}: ${m.text}${m.fault ? ` (see ${tilde(join(home, "logs"))})` : ""}`,
    },
  ];
}

/**
 * Upgrade leftovers (upgrade walkthrough §2.7): a `next` the launcher hasn't used, and the newest upgrade
 * whose outcome nobody has reported (its reason, so a start that keeps failing can be explained).
 */
export function upgradeChecks(home: string): CheckResult[] {
  const out: CheckResult[] = [];
  const app = join(home, "app");
  const next = linkTarget(app, "next");
  if (next)
    out.push({
      name: "upgrade",
      level: "warn",
      detail: `${tilde(join(app, "next"))} → ${tilde(next)}: the next start tries that slot on trial`,
    });
  const s = unreportedState(home);
  if (s) {
    const why = s.reason ? `: ${s.reason}` : s.state === "trial" ? ": it stopped before confirming" : "";
    out.push({
      name: "upgrade",
      level: s.state === "promoted" ? "ok" : "warn",
      detail: `${s.id} to ${s.to.tag} is ${s.state.replace("_", " ")}${why} (not reported yet; see ${tilde(join(home, "logs", "fushid.err.log"))})`,
    });
  }
  return out;
}

/**
 * The persona's config.yaml and acl.yaml in a `schemaVersion` this FUSHI reads (genericity plan §5.1): a
 * newer one FAILs, naming it, since fushid then refuses to start; nothing when both are fine.
 */
export function configVersionChecks(env: Env): CheckResult[] {
  const rt = env.runtime;
  if (!rt) return [];
  return versionProblems(resolvePaths(rt.home, rt.persona), tilde).map((detail) => ({
    name: "config files",
    level: "FAIL" as const,
    detail,
  }));
}

/** Every check; 3 and 4 run after a failure in 1 or 2 as well. */
export async function runDoctor(env: Env): Promise<DoctorReport> {
  const checks = [
    secretsCheck(env.paths),
    socketCheck(env.paths),
    ...(await launchdChecks(env)),
    ...configVersionChecks(env),
  ];
  const reachable = "daemon reachable";
  let client: Client;
  try {
    client = await Client.open({
      socketPath: env.paths.socketFile,
      clientVersion: env.version,
      ...env.client,
    });
  } catch (err) {
    if (!(err instanceof Unreachable)) throw err;
    checks.push({ name: reachable, level: "FAIL", detail: unreachableLine(err, env.paths.socketFile) });
    return { checks };
  }
  try {
    const w = client.welcome;
    checks.push({
      name: reachable,
      level: "ok",
      detail: `fushid ${w.serverVersion}, protocol ${w.protocolVersion}`,
    });
    let st: DaemonStatus;
    try {
      st = await client.request("daemon.status", {});
    } catch (err) {
      checks.push({ name: "daemon state", level: "FAIL", detail: (err as Error).message });
      return { checks };
    }
    const now = env.io.now();
    checks.push(...stateCheck(st, now));
    checks.push(...(await repoChecks(client, now)));
    checks.push(...(await toolHostChecks(client)));
    checks.push(...(await programChecks(client, now, st.programs)));
    if (st.toolHealth) checks.push(...toolHealthRows(st.toolHealth));
    if (st.toolCapture) checks.push(...toolCaptureRows(st.toolCapture));
    const summary = [
      `fushid ${st.serverVersion}`,
      `persona ${st.persona}`,
      `up since ${when(st.startedAt, now)}`,
      `sessions ${st.sessions.active} active, ${st.sessions.stopped} stopped`,
      `${plural(st.approvalsPending, "approval")} pending`,
      `headSeq ${st.headSeq}`,
    ].join(" · ");
    return { checks, summary };
  } finally {
    client.close();
  }
}

export function printDoctor(env: Env, report: DoctorReport): number {
  for (const c of report.checks) env.io.out(`${c.level.padEnd(4)} ${c.name}: ${c.detail}`);
  if (report.summary) env.io.out(report.summary);
  return report.checks.some((c) => c.level === "FAIL") ? 1 : 0;
}
