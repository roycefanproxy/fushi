// The install action (owner decision 2026-11-18, walkthrough write-scope.md; package installs added for the
// network floor, owner decision 4: the sandbox no longer reaches a package registry, so installs in owner
// sessions go through this card). `workspace_request {action: "install", command, path?}` from an owner DM
// session, on the owner's own message. The command is one of a short allowlist, parsed here (never by a
// shell) into an exact argv:
//
//   brew install|reinstall|upgrade|uninstall [--quiet|--verbose] <formula…>
//   pnpm add -g <package[@version]…>          a global tool; its packages' install scripts run
//   npm install -g <package[@version]…>       the same with npm
//   pnpm install --frozen-lockfile            a project's dependencies, in `path` (a granted folder), from
//   npm ci                                    its lockfile, with install scripts off
//
// Formula and package names only: no taps, URLs, git specs, paths, tarballs, or flags beyond a safe few. A
// project install is refused without its lockfile, with a `.pnpmfile.cjs` (code pnpm runs at install), and
// when the folder's `.npmrc` or `pnpm-workspace.yaml` sets a registry, a scripts or code setting, a place
// to write, or the network path differently from the owner's own `~/.npmrc` (`projectRefusal`). The
// owner's card shows the argv, the folder and the lockfile; on the tap fushid runs exactly it, outside the
// session's sandbox, with a time limit, its output streamed to the session's progress card and returned,
// and the run audited. Anything else stays an ordinary sandboxed command.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";

/** The package managers and subcommands the install action takes. */
export const INSTALL_SUBCOMMANDS = ["install", "reinstall", "upgrade", "uninstall"] as const;
/** Flags a command may carry besides the names (they change no target). */
const SAFE_FLAGS = new Set(["--quiet", "-q", "--verbose", "-v"]);
/** A Homebrew formula name: lowercase letters, digits and `+ - _ .`, an optional `@version`; no `/`. */
const FORMULA = /^[a-z0-9][a-z0-9+_.-]{0,63}(@[0-9][0-9a-z.]{0,15})?$/;
/** At most this many formulae in one command. */
export const MAX_FORMULAE = 10;
/** A run's wall-clock limit. */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** Where Homebrew lives (Apple silicon, then Intel). */
export const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] as const;

/** An npm package name, scoped or not, with an optional exact version or dist-tag. */
const PACKAGE =
  /^(@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}(@[0-9A-Za-z][0-9A-Za-z.+-]{0,63})?$/;
/** Flags a global npm or pnpm install may carry besides the names (they change no target). */
const PACKAGE_FLAGS = new Set(["--silent", "--no-fund", "--no-audit"]);
/** At most this many packages in one command. */
export const MAX_PACKAGES = 10;

export type InstallTool = "brew" | "npm" | "pnpm";

export interface InstallPlan {
  /** The argv as shown and run; `argv[0]` is the tool (fushid runs its absolute path). */
  argv: string[];
  /** The argv as one line, for the card and the audit (a project install names its folder). */
  shown: string;
  tool: InstallTool;
  /** A formula, a global package, or a project's dependencies (run in `folder`). */
  kind: "formula" | "global" | "project";
  /** A project install's folder (absolute). */
  folder?: string;
  /** The packages' own install scripts run (a global npm or pnpm install). */
  scripts: boolean;
}

type Parsed = { ok: true; plan: InstallPlan } | { ok: false; reason: string };

/**
 * The exact argv of an install `command` (and `path`, a project install's folder), or why it isn't one the
 * action takes. `--formula` is added to brew's `install`, `reinstall` and `upgrade` so a name can never
 * resolve to a cask (an app that may run its own installer); the card shows it.
 */
export function parseInstall(command: unknown, path?: unknown): Parsed {
  if (typeof command !== "string" || command.trim() === "")
    return { ok: false, reason: "`command` is the package-manager command, e.g. `brew install jq`" };
  if (command.length > 400) return { ok: false, reason: "the command is too long" };
  if (/[^\x20-\x7e]|[;&|<>`$(){}[\]*?!~'"\\]/.test(command))
    return { ok: false, reason: "only plain words: no shell syntax, quotes, globs or variables" };
  const words = command.trim().split(/\s+/);
  const [tool, sub, ...rest] = words;
  if (tool === "npm" || tool === "pnpm") return parsePackages(tool, sub, rest, path);
  if (tool !== "brew")
    return {
      ok: false,
      reason: `only \`brew\`, \`npm\` and \`pnpm\` commands are taken (got \`${(tool ?? "").slice(0, 20)}\`)`,
    };
  if (!(INSTALL_SUBCOMMANDS as readonly string[]).includes(sub ?? ""))
    return { ok: false, reason: `only \`brew ${INSTALL_SUBCOMMANDS.join("|")}\`` };
  const flags: string[] = [];
  const names: string[] = [];
  for (const w of rest) {
    if (w.startsWith("-")) {
      if (w === "--formula" || w === "--formulae") continue;
      if (!SAFE_FLAGS.has(w)) return { ok: false, reason: `the flag \`${w.slice(0, 30)}\` isn't taken` };
      if (!flags.includes(w)) flags.push(w);
    } else if (w.includes("/") || w.includes(":")) {
      return {
        ok: false,
        reason: `\`${w.slice(0, 60)}\` is a tap, URL or path: only formula names are taken`,
      };
    } else if (!FORMULA.test(w)) {
      return { ok: false, reason: `\`${w.slice(0, 60)}\` isn't a formula name` };
    } else if (!names.includes(w)) names.push(w);
  }
  if (names.length === 0) return { ok: false, reason: "name at least one formula" };
  if (names.length > MAX_FORMULAE) return { ok: false, reason: `at most ${MAX_FORMULAE} formulae at once` };
  const argv = ["brew", sub as string, ...(sub === "uninstall" ? [] : ["--formula"]), ...flags, ...names];
  return { ok: true, plan: { argv, shown: argv.join(" "), tool: "brew", kind: "formula", scripts: false } };
}

/**
 * `pnpm add -g …` / `npm install -g …` (package names only), or `pnpm install --frozen-lockfile` / `npm ci`
 * in `path`, which run with install scripts off (and pnpm's `.pnpmfile.cjs` ignored).
 */
function parsePackages(
  tool: "npm" | "pnpm",
  sub: string | undefined,
  rest: readonly string[],
  path: unknown,
): Parsed {
  const project =
    (tool === "pnpm" && sub === "install" && rest.length === 1 && rest[0] === "--frozen-lockfile") ||
    (tool === "npm" && sub === "ci" && rest.length === 0);
  if (project) {
    if (typeof path !== "string" || !isAbsolute(path))
      return {
        ok: false,
        reason: "a project install needs `path`: the project's folder, one granted to you",
      };
    const folder = resolve(path);
    const argv =
      tool === "pnpm"
        ? ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]
        : ["npm", "ci", "--ignore-scripts"];
    return {
      ok: true,
      plan: {
        argv,
        shown: `${argv.join(" ")} (in ${folder})`,
        tool,
        kind: "project",
        folder,
        scripts: false,
      },
    };
  }
  const globalSub = tool === "pnpm" ? "add" : "install";
  if (sub !== globalSub)
    return {
      ok: false,
      reason:
        tool === "pnpm"
          ? "only `pnpm add -g <package…>`, or `pnpm install --frozen-lockfile` with `path`"
          : "only `npm install -g <package…>`, or `npm ci` with `path`",
    };
  let global = false;
  const flags: string[] = [];
  const names: string[] = [];
  for (const w of rest) {
    if (w === "-g" || w === "--global") global = true;
    else if (w.startsWith("-")) {
      if (!PACKAGE_FLAGS.has(w)) return { ok: false, reason: `the flag \`${w.slice(0, 30)}\` isn't taken` };
      if (!flags.includes(w)) flags.push(w);
    } else if (w.includes(":") || w.startsWith(".") || /\.(tgz|tar|tar\.gz)$/.test(w)) {
      return {
        ok: false,
        reason: `\`${w.slice(0, 60)}\` is a URL, git spec, path or tarball: only package names are taken`,
      };
    } else if (!PACKAGE.test(w)) {
      return {
        ok: false,
        reason: `\`${w.slice(0, 60)}\` isn't a package name (\`name\`, \`@scope/name\`, \`name@1.2.3\`)`,
      };
    } else if (!names.includes(w)) names.push(w);
  }
  if (!global)
    return {
      ok: false,
      reason: `only a global install (\`-g\`); a project's dependencies are \`${tool === "pnpm" ? "pnpm install --frozen-lockfile" : "npm ci"}\` with \`path\``,
    };
  if (names.length === 0) return { ok: false, reason: "name at least one package" };
  if (names.length > MAX_PACKAGES) return { ok: false, reason: `at most ${MAX_PACKAGES} packages at once` };
  const argv = [tool, globalSub, "--global", ...flags, ...names];
  return { ok: true, plan: { argv, shown: argv.join(" "), tool, kind: "global", scripts: true } };
}

/** `.npmrc` keys a project may not set differently from the owner's own `~/.npmrc` (kebab-case). */
export const NPMRC_CHECKED: readonly string[] = [
  // where packages come from (and every scoped `@x:registry`)
  "registry",
  // code and scripts
  "ignore-scripts",
  "script-shell",
  "node-options",
  "onload-script",
  "pnpmfile",
  "global-pnpmfile",
  "ignore-pnpmfile",
  "unsafe-perm",
  "enable-pre-post-scripts",
  "manage-package-manager-versions",
  // places it writes
  "prefix",
  "cache",
  "store-dir",
  "virtual-store-dir",
  "modules-dir",
  "global-dir",
  "global-bin-dir",
  "userconfig",
  "globalconfig",
  // the network path
  "proxy",
  "https-proxy",
  "noproxy",
  "strict-ssl",
  "cafile",
  "ca",
];

/** An `.npmrc`'s settings, keys lowercased with `_` as `-` (values as written). */
export function parseNpmrc(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    out.set(line.slice(0, at).trim().toLowerCase().replaceAll("_", "-"), line.slice(at + 1).trim());
  }
  return out;
}

/** A camelCase `pnpm-workspace.yaml` key as its `.npmrc` spelling. */
const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The file system reads `projectRefusal` makes (tests). */
export interface ProjectFs {
  exists(path: string): boolean;
  read(path: string): string | undefined;
  isDir(path: string): boolean;
  realpath(path: string): string;
}

const realFs: ProjectFs = {
  exists: existsSync,
  read: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  },
  isDir: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  realpath: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  },
};

/**
 * Why fushid won't run a project install in `plan.folder`, or the lockfile it installs from. The folder
 * must be one the session may write (inside one of `grants`, by real path) and hold `package.json` and its
 * lockfile (`pnpm-lock.yaml`; `package-lock.json` or `npm-shrinkwrap.json`). Refused: a `.pnpmfile.cjs`
 * (pnpm), and an `.npmrc` or `pnpm-workspace.yaml` that sets one of `NPMRC_CHECKED` or a scoped
 * `@x:registry` to a value the owner's own `~/.npmrc` doesn't have (`registries` in the workspace file
 * always). Build-script allowlists (`onlyBuiltDependencies` and the like) aren't checked: no script runs.
 */
export function projectRefusal(
  plan: InstallPlan,
  o: { grants: readonly string[]; home: string; fs?: ProjectFs },
): { ok: true; lockfile: string } | { ok: false; reason: string } {
  const fs = o.fs ?? realFs;
  const folder = plan.folder as string;
  const real = fs.realpath(folder);
  const inside = (p: string, d: string) => p === d || p.startsWith(d.endsWith(sep) ? d : `${d}${sep}`);
  if (!o.grants.some((g) => inside(real, fs.realpath(g))))
    return { ok: false, reason: `${folder} isn't a folder you may write: ask the owner to grant it first` };
  if (!fs.isDir(real)) return { ok: false, reason: `${folder} isn't a folder` };
  if (!fs.exists(join(real, "package.json"))) return { ok: false, reason: `${folder} has no package.json` };
  const lockfiles = plan.tool === "pnpm" ? ["pnpm-lock.yaml"] : ["package-lock.json", "npm-shrinkwrap.json"];
  const lockfile = lockfiles.find((l) => fs.exists(join(real, l)));
  if (!lockfile)
    return {
      ok: false,
      reason: `${folder} has no ${lockfiles.join(" or ")}: a project install needs its lockfile`,
    };
  if (plan.tool === "pnpm" && fs.exists(join(real, ".pnpmfile.cjs")))
    return {
      ok: false,
      reason: `${folder} has a .pnpmfile.cjs, code pnpm runs at install: it isn't run outside the sandbox`,
    };
  const mine = parseNpmrc(fs.read(join(o.home, ".npmrc")) ?? "");
  const checked = (k: string) => NPMRC_CHECKED.includes(k) || k.endsWith(":registry");
  for (const [k, v] of parseNpmrc(fs.read(join(real, ".npmrc")) ?? ""))
    if (checked(k) && mine.get(k) !== v)
      return { ok: false, reason: `${folder}/.npmrc sets \`${k}\` differently from your own ~/.npmrc` };
  if (plan.tool === "pnpm") {
    const text = fs.read(join(real, "pnpm-workspace.yaml"));
    let ws: unknown;
    try {
      ws = text === undefined ? undefined : parseYaml(text);
    } catch {
      return { ok: false, reason: `${folder}/pnpm-workspace.yaml isn't valid YAML` };
    }
    if (ws && typeof ws === "object")
      for (const [k0, v] of Object.entries(ws as Record<string, unknown>)) {
        const k = kebab(k0);
        if (k === "registries" || (checked(k) && mine.get(k) !== String(v)))
          return {
            ok: false,
            reason: `${folder}/pnpm-workspace.yaml sets \`${k0}\` differently from your own ~/.npmrc`,
          };
      }
  }
  return { ok: true, lockfile };
}

/** Homebrew's absolute path on this machine, or undefined. */
export function brewPath(exists: (p: string) => boolean = existsSync): string | undefined {
  return BREW_PATHS.find((p) => exists(p));
}

/** npm's or pnpm's absolute path on `path` (the owner's PATH), or undefined. */
export function toolOnPath(
  name: "npm" | "pnpm",
  path: string | undefined,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  return (path ?? "")
    .split(":")
    .filter((d) => isAbsolute(d))
    .map((d) => join(d, name))
    .find((f) => exists(f));
}

export interface InstallRun {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** stdout and stderr, as captured (capped). */
  output: string;
  durationMs: number;
  error?: string;
}

/**
 * Runs the plan's argv outside any sandbox, as fushid: the tool by its absolute path, a basic environment
 * (FUSHI's secrets blocked; for npm and pnpm the owner's PATH, PNPM_HOME and NVM_DIR), brew's hints and
 * auto-update off, npm's and pnpm's version switching and update check off, a project install in its
 * folder, the time limit, and each output line handed to `onLine` as it comes.
 */
export async function runInstall(
  plan: InstallPlan,
  o: {
    /** The tool's absolute path (brew, npm or pnpm). */
    bin: string;
    secrets: Secrets;
    signal: AbortSignal;
    /** The owner's environment npm's and pnpm's own variables come from. */
    baseEnv?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    onLine?: (line: string) => void;
    now?: () => number;
  },
): Promise<InstallRun> {
  const now = o.now ?? Date.now;
  const started = now();
  let tail = "";
  const feed = (chunk: string) => {
    tail += chunk;
    const lines = tail.split("\n");
    tail = lines.pop() ?? "";
    for (const l of lines) if (l.trim() !== "") o.onLine?.(l.trim().slice(0, 200));
  };
  const brew = plan.tool === "brew";
  const r = await spawnProcess([o.bin, ...plan.argv.slice(1)], {
    env: brew ? { kind: "allowlist" } : { kind: "allowlist", extra: ["PNPM_HOME", "NVM_DIR"] },
    secrets: o.secrets,
    ...(o.baseEnv && !brew ? { baseEnv: o.baseEnv } : {}),
    ...(plan.folder ? { cwd: plan.folder } : {}),
    set: brew
      ? { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ENV_HINTS: "1", HOMEBREW_NO_ANALYTICS: "1" }
      : // A project's `packageManager` field never fetches and runs another pnpm.
        { npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false" },
    timeoutMs: o.timeoutMs ?? INSTALL_TIMEOUT_MS,
    signal: o.signal,
    capture: { bytes: 64 * 1024, lines: 400 },
    stderrCapture: { bytes: 64 * 1024, lines: 400 },
    onStdout: feed,
    onStderr: feed,
  });
  const output = [r.stdout.text, r.stderr.text, r.stdout.note, r.stderr.note]
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .join("\n")
    .trim();
  return {
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    aborted: r.aborted,
    output,
    durationMs: now() - started,
    ...(r.error ? { error: r.error } : {}),
  };
}
