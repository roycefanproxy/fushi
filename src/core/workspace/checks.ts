// Repo checks (`run_checks`, owner decision 2026-12-20): repos.yaml `checks` declares named build, lint
// and test commands as argv arrays (never shell strings). fushid validates them at config load, checks any
// optional `path` argument on disk (inside the worktree by realpath, no symlink leading out, never under
// `.git`, `node_modules` or vendored folders), and executes the argv directly with no shell in the worktree
// root inside a Seatbelt sandbox matching the coding session's Bash (same network floor, writes only in the
// worktree and the call's own temp folder), with an environment fushid builds (no session-set variables), a
// timeout and an output cap.
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { baseProfile, proxyEnv, SANDBOX_EXEC, wayIn } from "../manifests/sandbox.ts";
import { HostProxy } from "../network/proxy.ts";
import { developerToolDirs, withDeveloperTools } from "../process/devtools.ts";
import { gitWriteDenies, treeGitPlace, waysDown } from "../process/git-denies.ts";
import { type CheckVerifyProbe, spawnSupervisedCheck } from "../process/supervised.ts";
import { RUN_VAR } from "../process/tree.ts";
import type { Secrets } from "../secrets/file.ts";
import { pathForms } from "../sessions/fspaths.ts";

/** Maximum declared checks per repo in repos.yaml. */
export const CHECKS_MAX = 20;
/** Valid check name in repos.yaml `checks`. */
export const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Default wall-clock limit for one check run, in seconds. */
export const DEFAULT_CHECK_TIMEOUT_S = 120;
/** Maximum wall-clock limit a check may declare, in seconds. */
export const MAX_CHECK_TIMEOUT_S = 1800;
/** Per-stream output caps for `run_checks`. */
export const CHECK_OUTPUT_BYTES = 64 * 1024;
export const CHECK_OUTPUT_LINES = 400;

export type CheckEntry =
  | readonly string[]
  | {
      readonly command: readonly string[];
      readonly pathArg?: boolean | undefined;
      readonly timeoutSeconds?: number | undefined;
    };

export interface NormalizedCheck {
  readonly command: readonly string[];
  readonly pathArg: boolean;
  readonly timeoutMs: number;
}

export function normalizeCheck(entry: CheckEntry): NormalizedCheck {
  if (Array.isArray(entry)) {
    return { command: entry, pathArg: false, timeoutMs: DEFAULT_CHECK_TIMEOUT_S * 1000 };
  }
  const obj = entry as Exclude<CheckEntry, readonly string[]>;
  return {
    command: obj.command,
    pathArg: obj.pathArg === true,
    timeoutMs: (obj.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_S) * 1000,
  };
}

const words = (s: string): string[] => s.split(" ");

/** Shells and generic command-wrapping runners refused as a check's program (sanity net at config load). */
const REFUSED_SHELLS = new Set(
  words(
    "sh bash zsh dash ash ksh mksh pdksh fish csh tcsh pwsh powershell cmd busybox env eval exec command builtin noglob nocorrect coproc repeat source xargs nohup setsid sudo doas su expect script tmux screen osascript open launchctl sandbox-exec chroot timeout gtimeout nice ionice stdbuf unbuffer time watch gdb lldb strace dtrace direnv nix-shell parallel",
  ),
);

/** Network and remote tools refused as a check's program (sanity net at config load). */
const REFUSED_NETWORK = new Set(
  words(
    "curl wget fetch http https xh httpie lynx w3m links aria2c nc ncat netcat socat telnet ftp sftp scp ssh rsh rsync dig nslookup host ping ping6 traceroute tracepath mtr whois nmap openssl git gh glab hub aws gcloud gsutil az kubectl helm docker podman nerdctl terraform pulumi ansible vagrant",
  ),
);

/**
 * Why a check's argv is refused at config load, or undefined. Sanity net: refuses shells, command wrappers
 * and network tools (by lower-case basename, with and without trailing version digits), leading-dash
 * program names, `..` traversal in the program path, and control characters.
 */
export function checkCommandProblem(argv: readonly string[]): string | undefined {
  if (!Array.isArray(argv) || argv.length === 0) return "a check command needs at least a program name";
  for (const part of argv) {
    if (typeof part !== "string" || part.length === 0)
      return "every check argument must be a non-empty string";
    if (/[\0\r\n]/.test(part)) return "check arguments can't hold NUL or line breaks";
  }
  const prog = argv[0] as string;
  if (prog.startsWith("-")) return `a check program can't start with '-': ${prog}`;
  if (prog.split(/[\\/]/).includes("..")) return `a check program path can't contain '..': ${prog}`;
  const base = (prog.split(/[\\/]/).at(-1) ?? "").toLowerCase();
  if (base === "" || base === ".") return `invalid check program: ${prog}`;
  const unversioned = base.replace(/[0-9][0-9.]*$/, "") || base;
  if (REFUSED_SHELLS.has(base) || REFUSED_SHELLS.has(unversioned))
    return `refused check program '${prog}': shells and command runners are not allowed as repo checks`;
  if (REFUSED_NETWORK.has(base) || REFUSED_NETWORK.has(unversioned))
    return `refused check program '${prog}': network and remote tools are not allowed as repo checks`;
  return undefined;
}

/**
 * Whether a path segment names `.git`, including case-folded, macOS HFS+ ignorable-character,
 * trailing-dot/space and NTFS short-name (`git~1`) variants.
 */
export function isDotGit(name: string): boolean {
  // Strip HFS+/Unicode default-ignorable characters and trailing dots/spaces (git's own verify_path rules).
  const cleaned = name
    .replace(/[\u200c-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/g, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return cleaned === ".git" || /^git~[0-9]+$/.test(cleaned);
}

/** Dependency and vendored folder names that session-supplied paths may never enter (N2). */
export const FORBIDDEN_WORKTREE_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  "vendor",
  "vendored",
  "third_party",
  "third-party",
  "3rdparty",
  "bower_components",
  ".yarn",
  ".venv",
  "venv",
  "site-packages",
  ".tox",
  ".gradle",
  "jspm_packages",
  "__pypackages__",
  ".bundle",
  "pods",
  "carthage",
  ".pnpm",
  ".pnpm-store",
]);

export function isForbiddenWorktreeSegment(segment: string): boolean {
  return isDotGit(segment) || FORBIDDEN_WORKTREE_SEGMENTS.has(segment.toLowerCase());
}

function isWithin(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && r !== ".." && !isAbsolute(r));
}

export type ValidatedWorktreePath =
  | {
      readonly ok: true;
      /** Clean relative path with `/` separators (e.g. `pay/retry_test.go`, or `""` for `.`). */
      readonly relative: string;
      /** Argument form (e.g. `./pay` for folders when `dirDotSlash: true` or when `./` was passed). */
      readonly arg: string;
      /** True only when `allowMissing: true` and the final path does not exist on disk (e.g. deleted file). */
      readonly missing: boolean;
      /** True when the final existing target is a directory. */
      readonly isDir: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates one session-supplied path against `treeRoot`:
 *   - relative path only (no absolute path, no `~`, no `..`, no backslashes, no leading `-`, `:`, `@` or `+`, no NUL/control chars);
 *   - no segment naming `.git`, `node_modules` or a dependency/vendored folder (lexically or after resolving symlinks);
 *   - every existing prefix resolves inside `treeRoot`'s realpath, so no symlink leads out (not even temporarily);
 *   - final target exists as a regular file or folder (unless `allowMissing: true`, for deleted tracked files in `commit`/`repo_status`).
 */
export function validateWorktreePath(
  treeRoot: string,
  rawPath: unknown,
  opts: { allowMissing?: boolean; allowDot?: boolean; dirDotSlash?: boolean } = {},
): ValidatedWorktreePath {
  if (typeof rawPath !== "string" || rawPath.trim() === "")
    return { ok: false, reason: "path must be a non-empty string" };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and ASCII control characters in paths.
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return { ok: false, reason: "path can't hold control characters" };
  if (rawPath.includes("\\")) return { ok: false, reason: "path must use '/' separators" };
  if (rawPath.startsWith("-")) return { ok: false, reason: "path can't start with '-'" };
  if (rawPath.startsWith(":")) return { ok: false, reason: "path can't start with ':'" };
  if (rawPath.startsWith("@")) return { ok: false, reason: "path can't start with '@'" };
  if (rawPath.startsWith("+")) return { ok: false, reason: "path can't start with '+'" };
  if (rawPath.startsWith("~")) return { ok: false, reason: "path must be relative to the worktree" };
  if (isAbsolute(rawPath) || rawPath.startsWith("/"))
    return { ok: false, reason: "path must be relative to the worktree, not absolute" };

  let realRoot: string;
  try {
    realRoot = realpathSync(treeRoot);
  } catch {
    return { ok: false, reason: "worktree root is unreadable" };
  }

  const hadDotSlash = rawPath.startsWith("./");
  let rest = rawPath;
  if (rest === "." || rest === "./") rest = "";
  else if (hadDotSlash) rest = rest.slice(2);
  if (rest.endsWith("/") && rest.length > 0) rest = rest.slice(0, -1);

  const segments = rest === "" ? [] : rest.split("/");
  if (segments.length === 0) {
    if (!opts.allowDot) return { ok: false, reason: "name a specific file or folder inside the worktree" };
    return { ok: true, relative: "", arg: ".", missing: false, isDir: true };
  }

  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..")
      return { ok: false, reason: `path '${rawPath}' can't contain '..', '.' or empty segments` };
    if (isForbiddenWorktreeSegment(seg))
      return { ok: false, reason: `path '${rawPath}' enters forbidden folder '${seg}'` };
  }

  let cur = realRoot;
  let targetIsDir = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as string;
    cur = join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && opts.allowMissing && i === segments.length - 1) {
        const rel = segments.join("/");
        return { ok: true, relative: rel, arg: hadDotSlash ? `./${rel}` : rel, missing: true, isDir: false };
      }
      return { ok: false, reason: `path '${rawPath}' does not exist in the worktree` };
    }
    let resolved: string;
    try {
      resolved = realpathSync(cur);
    } catch {
      return { ok: false, reason: `path '${rawPath}' contains a broken or unreadable symlink` };
    }
    if (!isWithin(resolved, realRoot)) {
      return {
        ok: false,
        reason: st.isSymbolicLink()
          ? `path '${rawPath}' contains a symlink leading outside the worktree`
          : `path '${rawPath}' resolves outside the worktree`,
      };
    }
    const relResolved = relative(realRoot, resolved);
    if (relResolved !== "") {
      for (const rseg of relResolved.split(sep)) {
        if (isForbiddenWorktreeSegment(rseg))
          return { ok: false, reason: `path '${rawPath}' resolves into forbidden folder '${rseg}'` };
      }
    }
    if (i === segments.length - 1) {
      let target: ReturnType<typeof statSync>;
      try {
        target = statSync(cur);
      } catch {
        return { ok: false, reason: `path '${rawPath}' is unreadable` };
      }
      if (!target.isFile() && !target.isDirectory())
        return { ok: false, reason: `path '${rawPath}' must be a regular file or folder` };
      targetIsDir = target.isDirectory();
    }
  }

  const rel = segments.join("/");
  const arg = hadDotSlash || (opts.dirDotSlash === true && targetIsDir) ? `./${rel}` : rel;
  return { ok: true, relative: rel, arg, missing: false, isDir: targetIsDir };
}

/** Toolchain variables a check process inherits from the parent environment (never SSH_AUTH_SOCK or secrets). */
export const CHECK_ENV: readonly string[] = [
  "TERM",
  "GOPATH",
  "GOROOT",
  "GOFLAGS",
  "GOPROXY",
  "GOPRIVATE",
  "GONOSUMDB",
  "GONOPROXY",
  "GOTOOLCHAIN",
  "JAVA_HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "PNPM_HOME",
  "NVM_DIR",
];

/** The sandbox inputs for one `run_checks` call (matching the coding session's Bash sandbox). */
export interface CheckSandbox {
  readonly tree: string;
  /** Ephemeral per-call temp folder (created by fushid inside the session scratch, removed afterwards). */
  readonly tmp: string;
  readonly home: string;
  readonly fushiHome: string;
  /** Broad read denies from `codingReads` (empty for `readsHome` repos). */
  readonly broadReadDenies: readonly string[];
  /** Allowed reads re-opened inside `broadReadDenies` (from `codingReads`). */
  readonly readAllows: readonly string[];
  /** Hard read denies that always win over `readAllows` (secrets, knowledge, registry, logs, checkout). */
  readonly hardReadDenies: readonly string[];
  /** Hard write denies that always win over writes (FUSHI floor, neverWritable, checkout, shared memory). */
  readonly hardWriteDenies: readonly string[];
  /** Network floor: allowed private host patterns. */
  readonly allowedHosts: readonly string[];
  /** Network floor: denied multi-tenant host patterns. */
  readonly deniedHosts: readonly string[];
  /** `XDG_CONFIG_HOME` for restricted coding sessions (so tools don't warn on `~/.config`). */
  readonly configHome?: string | undefined;
}

export interface CheckRunRequest {
  readonly name: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly sandbox: CheckSandbox;
  readonly env: {
    readonly secrets: Secrets;
    readonly baseEnv?: NodeJS.ProcessEnv | undefined;
    readonly extra?: readonly string[] | undefined;
    readonly pass?: readonly string[] | undefined;
    readonly include?: readonly string[] | undefined;
    readonly never: readonly RegExp[];
  };
  readonly signal?: AbortSignal | undefined;
  /** Optional session process-tree tag and pgid recorder so `run_checks` processes die with the session (S3). */
  readonly run?:
    | {
        readonly tag: string;
        record(pgid: number): void;
      }
    | undefined;
}

export interface CheckRunResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutNote?: string | undefined;
  readonly stderrNote?: string | undefined;
  readonly deniedHosts: readonly string[];
  readonly durationMs: number;
  readonly refused?: string | undefined;
  /** True when the in-sandbox supervisor could not confirm all check processes exited (W1/V2). */
  readonly leftoversAlive?: boolean | undefined;
}

export type { CheckVerifyProbe } from "../process/supervised.ts";

export interface CheckRunner {
  run(req: CheckRunRequest): Promise<CheckRunResult>;
}

function sbpl(p: string): string {
  if (/["\\\n\r\0]/.test(p)) throw new Error(`a check path FUSHI can't put in a sandbox profile: ${p}`);
  return `"${p}"`;
}

const subpaths = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(subpath ${sbpl(p)})`).join(" ");
const literals = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => pathForms(p)))].map((p) => `(literal ${sbpl(p)})`).join(" ");

/**
 * Builds the macOS Seatbelt SBPL profile for one `run_checks` call:
 *   - same base and network floor as the coding session's Bash (no network unless private hosts are declared,
 *     then only the call's localhost HostProxy port);
 *   - writes strictly limited to the worktree and the call's own temp folder (+ /dev nodes and pnpm locks),
 *     with the tree's `.git` setup (`gitWriteDenies` + `waysDown`) and `hardWriteDenies` denied last;
 *   - reads matching the coding session's Bash (`broadReadDenies`, re-allowed `readAllows` + metadata ways in,
 *     then `hardReadDenies` last so secrets, knowledge docs, checkout and FUSHI internals stay unreadable).
 */
export function checkProfile(s: CheckSandbox, proxyPort?: number, uid = process.getuid?.() ?? 0): string {
  const git = gitWriteDenies(treeGitPlace(s.tree));
  const gitFiles = git.filter((d) => !d.folder).map((d) => d.path);
  const gitFolders = git.filter((d) => d.folder).map((d) => d.path);
  const gitWays = waysDown(
    git.map((d) => d.path),
    s.tree,
  );
  const lines = baseProfile({ tls: proxyPort !== undefined });
  if (proxyPort !== undefined) {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("bad proxy port");
    lines.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
  }
  lines.push(
    "(deny file-write*)",
    `(allow file-write* ${subpaths([s.tree, s.tmp])} ${literals(["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"])} (regex #"^/dev/fd/"))`,
    `(allow file-write* (regex #"^/private/tmp/pnpm-[a-z-]+-locks-${Number(uid)}(/|$)"))`,
  );
  if (s.hardWriteDenies.length > 0) lines.push(`(deny file-write* ${subpaths(s.hardWriteDenies)})`);
  const gitDenyParts = [
    ...(gitFiles.length + gitWays.length > 0 ? [literals([...gitFiles, ...gitWays])] : []),
    ...(gitFolders.length > 0 ? [subpaths(gitFolders)] : []),
  ];
  if (gitDenyParts.length > 0) lines.push(`(deny file-write* ${gitDenyParts.join(" ")})`);

  if (s.broadReadDenies.length > 0) {
    // Also deny `s.fushiHome` broadly so FUSHI state stays unreadable even when FUSHI_HOME sits outside `$HOME`;
    // `readAllows` re-opens only the repo's clone, scratch, caches, sources, packs and memory (N1/N5).
    const broadDenies = [...s.broadReadDenies, s.fushiHome];
    const allows = [...s.readAllows, s.tree, s.tmp];
    lines.push(`(deny file-read* ${subpaths(broadDenies)})`);
    lines.push(`(allow file-read* ${subpaths(allows)})`);
    const expandedAllows = [...new Set(allows.flatMap((p) => pathForms(p)))];
    const expandedRoots = [...new Set(broadDenies.flatMap((p) => pathForms(p)))];
    const ways = new Set<string>();
    for (const root of expandedRoots) for (const w of wayIn(expandedAllows, root)) ways.add(w);
    if (ways.size > 0) lines.push(`(allow file-read-metadata ${literals([...ways].sort())})`);
  }
  if (s.hardReadDenies.length > 0) lines.push(`(deny file-read* ${subpaths(s.hardReadDenies)})`);
  return lines.join("\n");
}

/**
 * Runs checks on macOS inside Seatbelt (`checkProfile`) under the in-sandbox supervisor
 * (`spawnSupervisedCheck`, W1/V2), with a per-call HostProxy for allowed private hosts.
 */
export function macCheckRunner(
  o: {
    sandboxExec?: string;
    verifyProbe?: CheckVerifyProbe;
    maxScanRounds?: number;
    reapDeadlineMs?: number;
  } = {},
): CheckRunner {
  const exe = o.sandboxExec ?? SANDBOX_EXEC;
  return {
    async run(req) {
      const started = Date.now();
      const s = req.sandbox;
      const proxy =
        s.allowedHosts.length > 0
          ? new HostProxy({
              allowed: s.allowedHosts,
              ...(s.deniedHosts.length > 0 ? { denied: s.deniedHosts } : {}),
            })
          : undefined;
      let port: number | undefined;
      let profile: string;
      try {
        port = proxy ? await proxy.start() : undefined;
        profile = checkProfile(s, port);
      } catch (err) {
        await proxy?.close();
        return refusedCheck(`the check sandbox could not start: ${(err as Error).message}`, started);
      }
      const set: Record<string, string> = {
        TMPDIR: s.tmp,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        npm_config_userconfig: "/dev/null",
        npm_config_update_notifier: "false",
      };
      if (req.run !== undefined) set[RUN_VAR] = req.run.tag;
      if (s.configHome !== undefined) set.XDG_CONFIG_HOME = s.configHome;
      const basePath = (req.env.baseEnv ?? process.env).PATH;
      const devDirs = developerToolDirs(req.env.baseEnv ?? process.env);
      if (basePath !== undefined && devDirs.length > 0) set.PATH = withDeveloperTools(basePath, devDirs);
      if (port !== undefined) {
        const url = `http://127.0.0.1:${port}`;
        Object.assign(set, proxyEnv(port), {
          npm_config_proxy: url,
          npm_config_https_proxy: url,
          pnpm_config_proxy: url,
          pnpm_config_https_proxy: url,
        });
      }

      try {
        const run = await spawnSupervisedCheck({
          sandboxExec: exe,
          profile,
          argv: req.argv,
          env: {
            kind: "allowlist",
            extra: [...new Set([...CHECK_ENV, ...(req.env.extra ?? [])])],
            credentials: {
              pass: req.env.pass ?? [],
              ...(req.env.include ? { include: req.env.include } : {}),
              never: req.env.never,
            },
          },
          set,
          secrets: req.env.secrets,
          ...(req.env.baseEnv ? { baseEnv: req.env.baseEnv } : {}),
          cwd: req.cwd,
          timeoutMs: req.timeoutMs,
          onSpawn: (pid: number) => {
            req.run?.record(pid);
          },
          capture: { bytes: CHECK_OUTPUT_BYTES, lines: CHECK_OUTPUT_LINES, mode: "headTail" },
          stderrCapture: { bytes: CHECK_OUTPUT_BYTES, lines: CHECK_OUTPUT_LINES, mode: "headTail" },
          ...(req.signal ? { signal: req.signal } : {}),
          ...(o.verifyProbe ? { verifyProbe: o.verifyProbe } : {}),
          ...(o.maxScanRounds !== undefined ? { maxScanRounds: o.maxScanRounds } : {}),
          ...(o.reapDeadlineMs !== undefined ? { reapDeadlineMs: o.reapDeadlineMs } : {}),
        });

        const baseStderr = run.error ? `${run.error}\n${run.stderr.text}`.trim() : run.stderr.text;
        const stderr = run.leftoversAlive
          ? [baseStderr, run.reapReason ?? "check left surviving background processes"]
              .filter(Boolean)
              .join("\n")
          : baseStderr;
        return {
          ok:
            run.exitCode === 0 &&
            !run.timedOut &&
            !run.aborted &&
            run.error === undefined &&
            !run.leftoversAlive,
          exitCode: run.exitCode,
          signal: run.signal,
          timedOut: run.timedOut,
          aborted: run.aborted,
          stdout: run.stdout.text,
          stderr,
          ...(run.stdout.note ? { stdoutNote: run.stdout.note } : {}),
          ...(run.stderr.note ? { stderrNote: run.stderr.note } : {}),
          deniedHosts: proxy ? [...proxy.denied] : [],
          durationMs: run.durationMs,
          ...(run.leftoversAlive ? { leftoversAlive: true } : {}),
        };
      } finally {
        await proxy?.close();
      }
    },
  };
}

/** Fail-closed runner on platforms without Seatbelt (Linux and others in M0). */
export function refusingCheckRunner(platform: string): CheckRunner {
  return {
    run: async () =>
      refusedCheck(
        `run_checks runs only on macOS in M0: on ${platform} the runner sandbox has no host proxy or write limit`,
        Date.now(),
      ),
  };
}

export function platformCheckRunner(platform: NodeJS.Platform = process.platform): CheckRunner {
  return platform === "darwin" ? macCheckRunner() : refusingCheckRunner(platform);
}

function refusedCheck(reason: string, started: number): CheckRunResult {
  return {
    ok: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    stdout: "",
    stderr: "",
    deniedHosts: [],
    durationMs: Date.now() - started,
    refused: reason,
  };
}

/**
 * Creates an isolated per-call temp folder inside fushid's private `tmpdir()` (never in any
 * session-writable folder, V1), runs one check, formats the response, and cleans up safely.
 */
export async function executeRepoCheck(o: {
  runner: CheckRunner;
  name: string;
  spec: CheckEntry;
  path?: string | undefined;
  tree: string;
  /** Fushid-private parent folder for the ephemeral per-call `TMPDIR` (defaults to `os.tmpdir()`). */
  privateTmpParent?: string | undefined;
  /** When true, points `XDG_CONFIG_HOME` at `<tmp>/config` inside the per-call private temp dir. */
  useConfigHome?: boolean | undefined;
  sandbox: Omit<CheckSandbox, "tmp" | "configHome">;
  env: CheckRunRequest["env"];
  signal?: AbortSignal | undefined;
  run?: CheckRunRequest["run"];
}): Promise<{ ok: boolean; text: string; result?: CheckRunResult }> {
  const norm = normalizeCheck(o.spec);
  const problem = checkCommandProblem(norm.command);
  if (problem !== undefined) return { ok: false, text: `Refused check '${o.name}': ${problem}.` };

  const argv = [...norm.command];
  if (o.path !== undefined) {
    if (!norm.pathArg) {
      return {
        ok: false,
        text: `Check '${o.name}' does not accept a \`path\` argument (set \`pathArg: true\` in repos.yaml if needed).`,
      };
    }
    const checked = validateWorktreePath(o.tree, o.path, { allowDot: true, dirDotSlash: true });
    if (!checked.ok) return { ok: false, text: `Refused path for check '${o.name}': ${checked.reason}.` };
    argv.push(checked.arg);
  }

  let realTree: string;
  try {
    realTree = realpathSync(o.tree);
  } catch {
    return { ok: false, text: "Worktree root is unreadable." };
  }

  // V1: `mkdtempSync` atomically creates a `0o700` dir in fushid's private `tmpdir()` (never in the
  // session's writable scratch folder) with no `chmodSync` TOCTOU window.
  const tmp = realpathSync(mkdtempSync(join(o.privateTmpParent ?? tmpdir(), "fushi-check-")));
  try {
    const result = await o.runner.run({
      name: o.name,
      argv,
      cwd: realTree,
      timeoutMs: norm.timeoutMs,
      sandbox: {
        ...o.sandbox,
        tmp,
        ...(o.useConfigHome ? { configHome: join(tmp, "config") } : {}),
      },
      env: o.env,
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.run ? { run: o.run } : {}),
    });
    return { ok: result.ok, text: formatCheckResult(o.name, argv, result), result };
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

export function formatCheckResult(name: string, argv: readonly string[], r: CheckRunResult): string {
  if (r.refused !== undefined) return `Check \`${name}\` could not run: ${r.refused}`;
  const secs = (r.durationMs / 1000).toFixed(r.durationMs < 10_000 ? 1 : 0);
  const status = r.leftoversAlive
    ? `failed (surviving background processes could not be reaped, ${secs}s)`
    : r.ok
      ? `passed (exit 0, ${secs}s)`
      : r.timedOut
        ? `timed out after ${secs}s`
        : r.aborted
          ? `aborted after ${secs}s`
          : r.exitCode !== null
            ? `failed (exit ${r.exitCode}, ${secs}s)`
            : `failed (${r.signal ?? "error"}, ${secs}s)`;
  const parts: string[] = [`Check \`${name}\` (\`${argv.join(" ")}\`): ${status}`];
  if (r.deniedHosts.length > 0) parts.push(`Sandbox blocked hosts: ${r.deniedHosts.join(", ")}`);
  const out = r.stdout.trimEnd();
  if (out !== "") parts.push(`stdout:\n${out}${r.stdoutNote ? `\n${r.stdoutNote}` : ""}`);
  const err = r.stderr.trimEnd();
  if (err !== "") parts.push(`stderr:\n${err}${r.stderrNote ? `\n${r.stderrNote}` : ""}`);
  return parts.join("\n\n");
}
