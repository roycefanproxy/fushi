// Setup (coordinator walkthrough §2.9, owner decisions 2026-11-17): a repo's declared `setup:` steps, run by
// fushid in a new coding tree after the tree is made and before its session starts. The coding desk
// (./starter.ts) sequences the steps, keeps their state and posts the owner's cards; this module is how one
// step runs:
//   - outside the session's sandbox, under a write-limited Seatbelt profile of its own (`setupProfile`):
//     writes only to the tree and the repo's cache folder (`~/.fushi/caches/<repo>`, its temp folder inside),
//     the tree's git setup denied again after the tree's allow: the shared git write-deny list (its config,
//     `hooks/`, `info/`, `modules/`, alternates and the files that redirect git:
//     src/core/process/git-denies.ts), the same a coding session's sandbox denies, and the folders on the
//     way to them;
//     `~/.ssh`, the secrets row's paths (src/core/sessions/profiles.ts `secretReadDenies`), all of
//     `~/.fushi` but the tree, the cache and the repo's clone, and the owner's checkout unreadable;
//   - network only through the runner's host proxy (src/core/network/proxy.ts) to an `install` step's
//     `hosts`; a `build` step gets none;
//   - the allowlisted environment plus the cache variables, never a secret, never `SSH_AUTH_SOCK`;
//   - package-manager caches and stores pointed into the cache folder (npm, pnpm, yarn, pip, Go);
//   - dependency install scripts off (`npm_config_ignore_scripts=true`, `pnpm_config_ignore_scripts=true`)
//     unless the step says `scripts: on` or the owner tapped [Run once with scripts].
// macOS only in M0: on Linux the runner sandbox has no host proxy or write limit, so setup is refused.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SetupStep } from "../config/schema.ts";
import { proxyEnv, SANDBOX_EXEC } from "../manifests/sandbox.ts";
import { HostProxy } from "../network/proxy.ts";
import { gitWriteDenies, treeGitPlace, waysDown } from "../process/git-denies.ts";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { pathForms } from "../sessions/fspaths.ts";
import { secretReadDenies } from "../sessions/profiles.ts";
import { type GitExec, type TreeRefused, treeGit } from "./worktrees.ts";

/** The places one step works with. */
export interface SetupPlaces {
  /** The coding tree: the working folder, writable but for its `.git` setup. */
  tree: string;
  /** `~/.fushi/caches/<repo>`: package caches and stores, and the step's temp folder. */
  cache: string;
  /** FUSHI's clone of the repo: readable (the tree borrows its objects), never writable. */
  clone?: string;
  /** The owner's home folder. */
  home: string;
  /** FUSHI's runtime home (`~/.fushi`): unreadable but for the tree, the cache and the clone. */
  fushiHome: string;
  /** The owner's checkout of the repo: unreadable. */
  checkout?: string;
}

/** One step's outcome. */
export interface StepRun {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** The step's last output lines (stdout and stderr as they came), at most `TAIL_LINES`. */
  tail: string[];
  /** Hosts the proxy refused. */
  deniedHosts: string[];
  ms: number;
  /** Set when the step never ran: why (Linux, a bad path). */
  refused?: string;
}

export interface SetupRunner {
  run(
    step: SetupStep,
    places: SetupPlaces,
    o: { scriptsOn: boolean; signal?: AbortSignal },
  ): Promise<StepRun>;
}

/** The output lines a step keeps (the failure card shows the last 20). */
export const TAIL_LINES = 60;

/** The cache variables (`<cache>/<folder>`), npm and pnpm by both their prefixes. */
const CACHE_VARS: ReadonlyArray<readonly [string, string]> = [
  ["npm_config_cache", "npm"],
  ["npm_config_store_dir", "pnpm-store"],
  ["pnpm_config_store_dir", "pnpm-store"],
  ["npm_config_cache_dir", "pnpm-cache"],
  ["pnpm_config_cache_dir", "pnpm-cache"],
  ["npm_config_state_dir", "pnpm-state"],
  ["pnpm_config_state_dir", "pnpm-state"],
  ["XDG_CACHE_HOME", "xdg-cache"],
  ["YARN_CACHE_FOLDER", "yarn"],
  ["PIP_CACHE_DIR", "pip"],
  ["GOMODCACHE", "go-mod"],
  ["GOCACHE", "go-build"],
];

/** The step's temp folder, inside the cache. */
export const setupTmp = (cache: string): string => join(cache, "tmp");

/** The variables a step runs with, on top of the allowlisted basics. */
export function setupEnv(
  cache: string,
  step: Pick<SetupStep, "kind">,
  scriptsOn: boolean,
  proxyPort?: number,
): Record<string, string> {
  const env: Record<string, string> = { TMPDIR: setupTmp(cache), npm_config_update_notifier: "false" };
  for (const [name, dir] of CACHE_VARS) env[name] = join(cache, dir);
  if (step.kind === "install") {
    const off = scriptsOn ? "false" : "true";
    env.npm_config_ignore_scripts = off;
    env.pnpm_config_ignore_scripts = off;
  }
  if (proxyPort !== undefined) {
    const url = `http://127.0.0.1:${proxyPort}`;
    Object.assign(env, proxyEnv(proxyPort), {
      npm_config_proxy: url,
      npm_config_https_proxy: url,
      pnpm_config_proxy: url,
      pnpm_config_https_proxy: url,
    });
  }
  return env;
}

/** A path as an SBPL string; a path that can't be one safely is refused. */
function sbpl(p: string): string {
  if (/["\\\n\r\0]/.test(p)) throw new Error(`a setup path FUSHI can't put in a sandbox profile: ${p}`);
  return `"${p}"`;
}

/** `(subpath …)` for every form of each path (as configured, its macOS alias, its real path). */
const subpaths = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(subpath ${sbpl(p)})`).join(" ");
const literals = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(literal ${sbpl(p)})`).join(" ");

/**
 * The write-limited Seatbelt profile of a setup step. Seatbelt lets the last matching rule win, so the
 * order is the policy: deny every write, allow the tree, the cache and the devices, deny the tree's git
 * setup again (`gitWriteDenies` for the tree's layout as its `.git` shows it, existing or not, and the
 * folders on the way to them inside the tree and the cache, which a step could otherwise rename aside, write
 * and rename back); deny reading the secrets, `~/.fushi` and the checkout, then allow reading the tree, the cache and
 * the clone again. Network: none, or the proxy's one port on localhost.
 */
export function setupProfile(p: SetupPlaces, proxyPort?: number, uid = process.getuid?.() ?? 0): string {
  const git = gitWriteDenies(treeGitPlace(p.tree));
  const gitFiles = git.filter((d) => !d.folder).map((d) => d.path);
  const gitFolders = git.filter((d) => d.folder).map((d) => d.path);
  // The folders on the way to them inside each place the step may write (the tree; the cache, should a
  // worktree's common `.git` ever sit there).
  const gitWays = [p.tree, p.cache].flatMap((top) =>
    waysDown(
      git.map((d) => d.path),
      top,
    ),
  );
  const readable = [p.tree, p.cache, ...(p.clone ? [p.clone] : [])];
  const lines = ["(version 1)", "(allow default)", "(deny network*)"];
  if (proxyPort !== undefined) {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("bad proxy port");
    lines.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
  }
  lines.push(
    "(deny file-write*)",
    `(allow file-write* ${subpaths([p.tree, p.cache])} ${literals(["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"])} (regex #"^/dev/fd/"))`,
    // pnpm keeps its store, folder and install locks in /tmp/pnpm-*-locks-<uid>, whatever TMPDIR says.
    `(allow file-write* (regex #"^/private/tmp/pnpm-[a-z-]+-locks-${Number(uid)}(/|$)"))`,
    `(deny file-write* ${literals([...gitFiles, ...gitWays])} ${subpaths(gitFolders)})`,
    `(deny file-read* ${subpaths([join(p.home, ".ssh"), p.fushiHome, ...(p.checkout ? [p.checkout] : []), ...secretReadDenies(p.home)])})`,
    `(allow file-read* ${subpaths(readable)})`,
  );
  // The folders on the way to them, as metadata only (`lstat`, so `realpath` works: pnpm canonicalizes
  // its `--dir`), never their listings or other files: they sit inside the denied ~/.fushi.
  const ways = wayIn(readable, p.fushiHome);
  if (ways.length > 0) lines.push(`(allow file-read-metadata ${literals(ways)})`);
  return lines.join("\n");
}

/** The folders from `top` (included) down to each path's parent, for paths inside `top`. */
function wayIn(paths: readonly string[], top: string): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    if (path === top || !path.startsWith(`${top}/`)) continue;
    for (let d = dirname(path); d.length >= top.length; d = dirname(d)) {
      out.add(d);
      if (d === top) break;
    }
  }
  return [...out].sort();
}

/** Keeps the last `max` lines of what a step writes. */
export class Tail {
  readonly #max: number;
  #lines: string[] = [];
  #partial = "";
  constructor(max = TAIL_LINES) {
    this.#max = max;
  }
  push(text: string): void {
    const parts = (this.#partial + text).split(/\r?\n|\r/);
    this.#partial = parts.pop() ?? "";
    for (const l of parts) this.#lines.push(l.slice(0, 400));
    if (this.#lines.length > this.#max) this.#lines = this.#lines.slice(-this.#max);
  }
  lines(): string[] {
    const all = this.#partial === "" ? this.#lines : [...this.#lines, this.#partial.slice(0, 400)];
    return all.slice(-this.#max);
  }
}

/** The runner on macOS: the host proxy, `sandbox-exec` with `setupProfile`, the shared spawn helper. */
export function macSetupRunner(o: {
  secrets: () => Secrets;
  baseEnv?: NodeJS.ProcessEnv;
  sandboxExec?: string;
}): SetupRunner {
  const exe = o.sandboxExec ?? SANDBOX_EXEC;
  return {
    async run(step, places, r) {
      const started = Date.now();
      const hosts = step.kind === "install" ? step.hosts : [];
      const proxy = hosts.length > 0 ? new HostProxy({ allowed: hosts }) : undefined;
      let profile: string;
      let port: number | undefined;
      try {
        port = proxy ? await proxy.start() : undefined;
        profile = setupProfile(places, port);
      } catch (err) {
        await proxy?.close();
        return refusedRun(`the setup sandbox could not start: ${(err as Error).message}`, started);
      }
      const tail = new Tail();
      const run = await spawnProcess([exe, "-p", profile, ...step.command], {
        env: { kind: "allowlist" },
        set: setupEnv(places.cache, step, r.scriptsOn, port),
        secrets: o.secrets(),
        ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
        cwd: places.tree,
        timeoutMs: step.timeoutMinutes * 60_000,
        capture: { bytes: 65_536 },
        stderrCapture: { bytes: 65_536 },
        onStdout: (t) => tail.push(t),
        onStderr: (t) => tail.push(t),
        ...(r.signal ? { signal: r.signal } : {}),
      });
      await proxy?.close();
      if (run.error !== undefined) tail.push(`\n${run.error}\n`);
      return {
        ok: run.exitCode === 0 && !run.timedOut && !run.aborted && run.error === undefined,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        aborted: run.aborted,
        tail: tail.lines(),
        deniedHosts: proxy ? [...proxy.denied] : [],
        ms: Date.now() - started,
      };
    },
  };
}

/** Setup refused: no runner on this platform (Linux and others in M0). */
export function refusingSetupRunner(platform: string): SetupRunner {
  return {
    run: async () =>
      refusedRun(
        `setup runs only on macOS in M0: on ${platform} the runner sandbox has no host proxy or write limit`,
        Date.now(),
      ),
  };
}

export function platformSetupRunner(o: {
  secrets: () => Secrets;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): SetupRunner {
  const platform = o.platform ?? process.platform;
  return platform === "darwin" ? macSetupRunner(o) : refusingSetupRunner(platform);
}

function refusedRun(reason: string, started: number): StepRun {
  return {
    ok: false,
    exitCode: null,
    timedOut: false,
    aborted: false,
    tail: [],
    deniedHosts: [],
    ms: Date.now() - started,
    refused: reason,
  };
}

// ---- Reading a step's output ----

/**
 * The packages whose build scripts an install skipped, as its output names them (pnpm's "Ignored build
 * scripts: a, b.", yarn's "<pkg> lists build scripts, but its build has been disabled"), each once.
 */
export function skippedScripts(lines: readonly string[]): string[] {
  const out = new Set<string>();
  const text = lines.join("\n");
  for (const m of text.matchAll(/Ignored build scripts:\s*([^\n]+?)\.?\s*(?:Run |\n|$)/gi))
    for (const name of (m[1] ?? "").split(/,\s*/)) {
      const n = name
        .trim()
        .replace(/[\s.│|]+$/, "")
        .trim();
      if (/^[@a-z0-9][\w./@-]{0,200}$/i.test(n)) out.add(n);
    }
  for (const m of text.matchAll(
    /(@?[\w./-]+?)@(?:npm:)?[\w.+-]+ lists build scripts, but its build has been disabled/gi,
  ))
    if (m[1]) out.add(m[1]);
  return [...out];
}

/** Output of a failed step that points to skipped install scripts (native builds, binary downloads). */
const SCRIPT_HINTS =
  /ignored build scripts|approve-builds|pnpm rebuild|npm rebuild|node-gyp|prebuild-install|Could not locate the bindings file|was compiled against a different Node\.js|postinstall|install script|lists build scripts/i;

export function pointsToScripts(lines: readonly string[]): boolean {
  return SCRIPT_HINTS.test(lines.join("\n"));
}

// ---- Re-runs bound to the dependency files ----

/** Files whose change may need setup again: manifests, lockfiles and package-manager settings. */
const DEPENDENCY_FILES =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|\.npmrc|\.pnpmfile\.cjs|bun\.lockb?|go\.mod|go\.sum|go\.work|go\.work\.sum|Cargo\.toml|Cargo\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|setup\.py|setup\.cfg|Gemfile(\.lock)?|\.node-version|\.nvmrc|\.tool-versions)$/;

export const isDependencyFile = (path: string): boolean => DEPENDENCY_FILES.test(path);

/**
 * The dependency files a tree changed since `base` (committed or not, new ones included), sorted, and a
 * hash of their paths and contents: a [Run setup] tap runs only while the files still hash the same. git is
 * pinned to the tree's own `.git` (`treeGit`); a tree whose `.git` could point elsewhere is refused.
 */
export async function dependencyChanges(
  git: GitExec,
  tree: string,
  base: string,
  refused?: TreeRefused,
): Promise<{ files: string[]; hash: string } | { error: string }> {
  const run = (args: string[]) => treeGit(git, tree, args, { timeoutMs: 60_000 }, { refused });
  const diff = await run([
    "diff",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=all",
    base,
    "--",
  ]);
  if (diff.refused !== undefined) return { error: `fushid didn't run git in the tree: ${diff.refused}` };
  if (diff.code !== 0) return { error: diff.stderr.trim().split("\n").at(-1) ?? "git diff failed" };
  const untracked = await run(["ls-files", "--others", "--exclude-standard"]);
  const files = [...new Set([...diff.stdout.split("\n"), ...untracked.stdout.split("\n")])]
    .map((f) => f.trim())
    .filter((f) => f !== "" && isDependencyFile(f))
    .sort();
  return { files, hash: dependencyHash(tree, files) };
}

/** sha256 over each file's path and content (`<gone>` for a deleted one), in order. */
export function dependencyHash(tree: string, files: readonly string[]): string {
  const h = createHash("sha256");
  for (const f of files) {
    h.update(f);
    h.update("\0");
    const p = join(tree, f);
    try {
      h.update(lstatSync(p).isFile() ? readFileSync(p) : Buffer.from("<not a file>"));
    } catch {
      h.update("<gone>");
    }
    h.update("\0");
  }
  return h.digest("hex");
}
