// The LaunchAgent (T16, walkthrough launchagent.md §2): its label, the plist `fushi install` writes, the
// `fushi` shim, and what `launchctl print` says about the job. Pure functions plus the System port the
// installer runs `launchctl`, `plutil`, `ps` and `lsof` through (tests give it a fake).
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawnProcess } from "../core/process/spawn.ts";

export const LABEL_PREFIX = "fushi.fushid.";
/** fushid's PATH under launchd (Q6); sessions take theirs from the owner's shell or `process.path`. */
export const LAUNCHD_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
/** The line that marks a shim as FUSHI's: `fushi uninstall` removes only a file that has it. */
export const SHIM_MARKER = "# fushi shim, written by `fushi install`";

export const label = (persona: string): string => `${LABEL_PREFIX}${persona}`;

export function plistFile(home: string, persona: string): string {
  return join(home, "Library", "LaunchAgents", `${label(persona)}.plist`);
}

export const shimFile = (home: string): string => join(home, ".local", "bin", "fushi");

export interface PlistInput {
  persona: string;
  /** The node binary (the installer's `process.execPath`). */
  node: string;
  /** The runtime home, `~/.fushi`. */
  fushiHome: string;
  /** Set only when the installer ran with `FUSHI_HOME`: then the plist carries it. */
  fushiHomeOverride?: string;
}

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The launcher (upgrade walkthrough §2.7): the LaunchAgent's start command, part of no release and holding
 * no state. At every start it consumes `app/next` if present (renamed to `next.used` before it is used, so
 * a crash or a reboot can't use it twice) and runs that slot; otherwise it runs `current`. One line per
 * start goes to stderr (launchd's `fushid.err.log`). A missing slot exits 78, and launchd tries again.
 */
export function renderLauncher(node: string, fushiHome: string): string {
  const app = join(fushiHome, "app");
  return [
    `app=${sq(app)}`,
    "slot=",
    "via=current",
    'if [ -L "$app/next" ]; then',
    "  # One shot: renamed away before it is used, so a crash or a reboot can't use it twice.",
    '  rm -f "$app/next.used"',
    '  slot=$(readlink "$app/next") && mv -f "$app/next" "$app/next.used" || slot=',
    '  [ -n "$slot" ] && via=next && echo "fushid-start: $(date -u +%Y-%m-%dT%H:%M:%SZ) trying next $slot" >&2',
    "fi",
    'if [ -z "$slot" ]; then',
    '  slot=$(readlink "$app/current") || { echo "fushid-start: no current slot" >&2; exit 78; }',
    '  echo "fushid-start: $(date -u +%Y-%m-%dT%H:%M:%SZ) current $slot" >&2',
    "fi",
    // A relative link names a folder in the app folder: exec by its absolute path.
    'case "$slot" in /*) ;; *) slot="$app/$slot" ;; esac',
    'cd "$slot" || exit 78',
    "export FUSHI_START_VIA=$via",
    `exec ${sq(node)} "$slot/src/daemon/main.ts"`,
    "",
  ].join("\n");
}

/** The plist: never secrets or config (those are in the runtime home, read live). */
export function renderPlist(i: PlistInput): string {
  const app = join(i.fushiHome, "app");
  const logs = join(i.fushiHome, "logs");
  const env: Array<[string, string]> = [
    ["PATH", LAUNCHD_PATH],
    ["LANG", "en_US.UTF-8"],
  ];
  if (i.fushiHomeOverride) env.push(["FUSHI_HOME", i.fushiHomeOverride]);
  const str = (s: string) => `<string>${xml(s)}</string>`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  ${str(label(i.persona))}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    ${str("/bin/sh")}`,
    `    ${str("-c")}`,
    `    ${str(renderLauncher(i.node, i.fushiHome))}`,
    `    ${str("fushid-start")}`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  ${str(app)}`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env.flatMap(([k, v]) => [`    <key>${xml(k)}</key>`, `    ${str(v)}`]),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>30</integer>",
    "  <key>ExitTimeOut</key>",
    "  <integer>20</integer>",
    "  <key>StandardOutPath</key>",
    `  ${str(join(logs, "fushid.out.log"))}`,
    "  <key>StandardErrorPath</key>",
    `  ${str(join(logs, "fushid.err.log"))}`,
    "  <key>Umask</key>",
    "  <integer>63</integer>",
    "  <key>ProcessType</key>",
    "  <string>Standard</string>",
    "  <key>LimitLoadToSessionType</key>",
    "  <string>Aqua</string>",
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** A `/bin/sh` script, so it works from bash, zsh and fish alike. */
export function renderShim(node: string, fushiHome: string): string {
  const cli = join(fushiHome, "app", "current", "src", "cli", "main.ts");
  return `#!/bin/sh\n${SHIM_MARKER}; \`fushi uninstall\` removes it.\nexec '${node.replace(/'/g, "'\\''")}' '${cli.replace(/'/g, "'\\''")}' "$@"\n`;
}

/** The line that puts `~/.local/bin` on PATH for the owner's shell. */
export function pathLine(shell: string | undefined): string {
  const name = (shell ?? "").split("/").pop();
  if (name === "fish") return "fish_add_path ~/.local/bin";
  if (name === "zsh") return `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`;
  if (name === "bash") return `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bash_profile`;
  return 'export PATH="$HOME/.local/bin:$PATH"  (in your shell\'s startup file)';
}

export interface JobState {
  loaded: boolean;
  pid?: number;
  lastExit?: number;
  state?: string;
}

/** A last exit code's meaning: `fault` false for a clean shutdown and for a restart someone asked for. */
export interface ExitMeaning {
  /** One or two words for the status line: `75 (restart)`. */
  word: string;
  /** What happened, for `fushi doctor`. */
  text: string;
  fault: boolean;
}

/**
 * The exit codes (launchagent walkthrough §3, upgrade walkthrough §2.7): fushid's (src/daemon/shutdown.ts
 * `EXIT`) and the launcher's 78 for a missing slot. Any other code is a crash.
 */
const EXITS: Readonly<Record<number, ExitMeaning>> = {
  0: { word: "clean", text: "a clean shutdown", fault: false },
  70: { word: "deadline missed", text: "the shutdown missed its 15 s deadline", fault: true },
  75: {
    word: "restart",
    text: "a restart (an upgrade's switch, a trial giving up, or fushi shutdown --restart)",
    fault: false,
  },
  78: {
    word: "start refused",
    text: "the start was refused (config, secrets permissions, the registry, or no slot to run)",
    fault: true,
  },
  130: { word: "second signal", text: "a second signal during a shutdown", fault: true },
};

export function exitMeaning(code: number): ExitMeaning {
  return EXITS[code] ?? { word: "crash", text: "a crash", fault: true };
}

/** `last exit 75 (restart)` for the status line; a clean exit is plain `last exit 0`. */
export function lastExitWords(code: number): string {
  return code === 0 ? "last exit 0" : `last exit ${code} (${exitMeaning(code).word})`;
}

/** What `launchctl print gui/<uid>/<label>` says (exit non-zero: not loaded). */
export function parsePrint(code: number | null, stdout: string): JobState {
  if (code !== 0) return { loaded: false };
  const out: JobState = { loaded: true };
  const pid = stdout.match(/^\s*pid = (\d+)/m);
  if (pid) out.pid = Number(pid[1]);
  const last = stdout.match(/^\s*last exit code = (-?\d+)/m);
  if (last) out.lastExit = Number(last[1]);
  const state = stdout.match(/^\s*state = (\S+)/m);
  if (state?.[1]) out.state = state[1];
  return out;
}

/** Where the runtime lives, for the commands that act on the machine rather than through the socket. */
export interface Runtime {
  /** The runtime home (`~/.fushi`, or `FUSHI_HOME`). */
  home: string;
  persona: string;
  socketFile: string;
  registryFile: string;
  /** `FUSHI_HOME` was set: the plist carries it, and no `~/fushi` is moved. */
  override?: string;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The machine the installer acts on: tests replace all of it. */
export interface System {
  home: string;
  uid: number;
  node: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** `launchctl`, `plutil`, `ps`, `lsof`: argv only, never a shell. */
  run(argv: readonly string[]): Promise<RunResult>;
  sleep(ms: number): Promise<void>;
  /** Signals a process; false when it is gone. */
  kill(pid: number, signal: NodeJS.Signals): boolean;
  /** The process still exists. */
  alive(pid: number): boolean;
}

/** A fushid process of this user, found by `ps` and confirmed by its checkout's package.json. */
export interface FushidProcess {
  pid: number;
  args: string;
  /** The checkout it runs from. */
  root: string;
}

/** `ps -o pid= -o command=` lines. */
export function parsePs(stdout: string): Array<{ pid: number; args: string }> {
  const out: Array<{ pid: number; args: string }> = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (m) out.push({ pid: Number(m[1]), args: (m[2] as string).trim() });
  }
  return out;
}

/** The daemon entry point a command line runs (`src/daemon/main.ts`, or the build's), not `--check`. */
export function daemonScript(args: string): string | undefined {
  if (/\s--(?:adapter-)?check(?:\s|$)/.test(args)) return undefined;
  for (const word of args.split(/\s+/))
    if (/(?:^|\/)(?:dist\/)?src\/daemon\/main\.[tj]s$/.test(word)) return word;
  return undefined;
}

/** The checkout a daemon script belongs to, when its package.json names FUSHI. */
export function fushiRoot(script: string, cwd: string | undefined): string | undefined {
  const abs = isAbsolute(script) ? script : cwd ? resolve(cwd, script) : undefined;
  if (!abs) return undefined;
  const root = abs.replace(/\/(?:dist\/)?src\/daemon\/main\.[tj]s$/, "");
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown };
    return pkg.name === "fushi" ? root : undefined;
  } catch {
    return undefined;
  }
}

/** This user's fushid processes (any persona, any checkout): `ps`, then each one's cwd from `lsof`. */
export async function fushidProcesses(sys: System): Promise<FushidProcess[]> {
  const ps = await sys.run(["ps", "-x", "-U", String(sys.uid), "-o", "pid=", "-o", "command="]);
  if (ps.code !== 0) return [];
  const out: FushidProcess[] = [];
  for (const p of parsePs(ps.stdout)) {
    const script = daemonScript(p.args);
    if (!script || p.pid === process.pid) continue;
    let cwd: string | undefined;
    if (!isAbsolute(script)) {
      const l = await sys.run(["lsof", "-a", "-p", String(p.pid), "-d", "cwd", "-Fn"]);
      cwd = l.stdout
        .split("\n")
        .find((x) => x.startsWith("n"))
        ?.slice(1);
    }
    const root = fushiRoot(script, cwd);
    if (root) out.push({ pid: p.pid, args: p.args, root });
  }
  return out;
}

/**
 * A node path that survives upgrades: the first `node` on PATH that is the running binary (Homebrew's
 * `/opt/homebrew/bin/node` links to a versioned `Cellar/node/<version>/bin/node`, removed by the next
 * upgrade); the running binary's own path otherwise.
 */
export function stableNode(execPath: string, path: string | undefined): string {
  let self: string;
  try {
    self = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of (path ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const candidate = join(dir, "node");
    try {
      if (candidate !== self && realpathSync(candidate) === self) return candidate;
    } catch {
      // not there
    }
  }
  return execPath;
}

export function realSystem(home: string): System {
  return {
    home,
    uid: process.getuid?.() ?? 0,
    node: stableNode(process.execPath, process.env.PATH),
    env: process.env,
    platform: process.platform,
    run: async (argv) => {
      const r = await spawnProcess(argv, {
        env: { kind: "allowlist" },
        secrets: new Map(),
        // Above the plist's ThrottleInterval (30 s): a kickstart that soon after the last launch blocks until then.
        timeoutMs: 60_000,
        capture: { bytes: 262_144 },
      });
      return { code: r.exitCode, stdout: r.stdout.text, stderr: r.stderr.text || (r.error ?? "") };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  };
}

export async function jobState(sys: System, persona: string): Promise<JobState> {
  const r = await sys.run(["launchctl", "print", `gui/${sys.uid}/${label(persona)}`]);
  return parsePrint(r.code, r.stdout);
}
