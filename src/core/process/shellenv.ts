// The owner's login-shell environment for sessions (T16 Q7, walkthrough launchagent.md journey f). Under
// launchd fushid starts with a minimal environment, so it runs the owner's login shell once through the
// spawn helper (`env -0` between two markers, 15 s timeout), keeps the result in memory, and filters it:
// names that look secret, values that look secret (a JWT, `Bearer …`, a PEM block, credentials in a URL,
// a long random string) and FUSHI's own secrets are dropped. Owner sessions get the filtered set, coding
// sessions an allowlist of it, group sessions nothing from the shell. `process.env.include`/`exclude` and
// `process.path` (persona config) are applied at every read, so they are live; `process.shell` and edits
// of the shell's config files (stamps checked each minute) trigger a new capture. A capture that fails keeps
// the last good set and tells the owner once. Only names ever leave this module in a report.
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Secrets } from "../secrets/file.ts";
import { type ProfileMark, profileDef, type SessionProfile } from "../sessions/profile-registry.ts";
import { every } from "../util/timers.ts";
import type { Dropped, EnvReport } from "./envreport.ts";
import { anyGlob, credentialName, neverPassed, secretValueReason } from "./envshape.ts";

export { globMatch, looksRandom, secretValueReason } from "./envshape.ts";

import { resolvedProgram } from "./programs.ts";
import { BASIC_ENV, buildEnv, type SpawnOptions, type SpawnResult, spawnProcess } from "./spawn.ts";

/** A session's profile: its environment kind is the registry's (`env`, src/core/sessions/profile-registry.ts). */
export type SessionKind = SessionProfile;

export interface EnvRules {
  include: readonly string[];
  exclude: readonly string[];
  /**
   * `sessions.env.pass`: exact names passed though their name looks like a credential (./envshape.ts).
   * Never FUSHI's own or the bot's.
   */
  pass?: readonly string[];
}

const SHELL_INTERNAL = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);

/** Coding sessions' allowlist (T12 Q6, extended by T16 Q7): exact names and `*` globs. */
export const CODING_ALLOW: readonly string[] = [
  ...BASIC_ENV,
  "LC_*",
  "SSH_AUTH_SOCK",
  "SHELL",
  "TERM",
  "GO*",
  "*PROXY",
  "*_proxy",
  "NO_PROXY",
  "no_proxy",
  "PNPM_HOME",
  "JAVA_HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "NVM_DIR",
];

export interface FilterInput {
  raw: Readonly<Record<string, string>>;
  secrets: Secrets;
  rules: EnvRules;
  /** Names no list passes (envshape.ts `neverPassedFor`). */
  never: readonly RegExp[];
}

/** The shell's variables minus what looks secret, and what was dropped (names and reasons only). */
export function filterEnv(i: FilterInput): { passed: Record<string, string>; dropped: Dropped[] } {
  const secretNames = new Set([...i.secrets.keys()].map((k) => k.toUpperCase()));
  const secretValues = [...i.secrets.values()].filter((v) => v !== "");
  const passed: Record<string, string> = {};
  const dropped: Dropped[] = [];
  for (const name of Object.keys(i.raw).sort()) {
    const value = i.raw[name] as string;
    const reason = dropReason(name, value, secretNames, secretValues, i.rules, i.never);
    if (reason) dropped.push({ name, reason });
    else passed[name] = value;
  }
  return { passed, dropped };
}

function dropReason(
  name: string,
  value: string,
  secretNames: ReadonlySet<string>,
  secretValues: readonly string[],
  rules: EnvRules,
  never: readonly RegExp[],
): string | undefined {
  if (secretNames.has(name.toUpperCase())) return "a FUSHI secret";
  if (neverPassed(name, never)) return "bot or FUSHI credentials";
  if (secretValues.some((v) => value.includes(v))) return "holds a FUSHI secret";
  if (anyGlob(rules.exclude, name)) return "excluded by process.env.exclude";
  if (SHELL_INTERNAL.has(name)) return "shell internal";
  // One rule for every session (safeguards §3): a credential-shaped name passes only by `sessions.env.pass`;
  // `process.env.include` doesn't override it (it keeps a value that only looks secret).
  if (rules.pass?.includes(name)) return undefined;
  if (credentialName(name)) return "secret-like name";
  if (anyGlob(rules.include, name)) return undefined;
  return secretValueReason(value);
}

/** The argv that prints the login shell's environment between two markers. */
export function captureArgv(shell: string): string[] {
  const script = `echo ${START}; /usr/bin/env -0; echo; echo ${END}`;
  const name = basename(shell);
  // zsh and bash read their rc files only when interactive; fish reads config.fish either way.
  if (name === "fish") return [shell, "-l", "-c", script];
  if (name === "zsh" || name === "bash") return [shell, "-l", "-i", "-c", script];
  return [shell, "-l", "-c", script];
}
const START = "__FUSHI_ENV_START__";
const END = "__FUSHI_ENV_END__";

/** The variables between the markers, or undefined when they aren't both there. */
export function parseCapture(stdout: string): Record<string, string> | undefined {
  const a = stdout.indexOf(`${START}\n`);
  const b = stdout.lastIndexOf(`\n${END}`);
  if (a < 0 || b < 0 || b < a) return undefined;
  const body = stdout.slice(a + START.length + 1, b);
  const out: Record<string, string> = {};
  for (const entry of body.split("\0")) {
    const e = entry.replace(/^\n+/, "");
    const eq = e.indexOf("=");
    if (eq <= 0) continue;
    const name = e.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    out[name] = e.slice(eq + 1);
  }
  return out;
}

/** The shell config files watched for changes: the common rc files and everything under fish's folder. */
export function watchedFiles(home: string): string[] {
  const files = [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".bash_profile", ".bashrc", ".profile"].map(
    (f) => join(home, f),
  );
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || files.length > 500) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) files.push(p);
    }
  };
  walk(join(home, ".config", "fish"), 0);
  return files;
}

function stamps(files: readonly string[]): string {
  return files
    .map((f) => {
      try {
        const s = statSync(f, { bigint: true });
        return `${f}:${s.mtimeNs}:${s.size}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join("|");
}

export interface ProcessConfig {
  shell?: string | undefined;
  path?: readonly string[] | undefined;
  env: EnvRules;
}

export interface ShellEnvOptions {
  config: () => ProcessConfig;
  /** `sessions.env.pass`: exact names passed though their name looks like a credential. Read live. */
  pass?: () => readonly string[];
  secrets: () => Secrets;
  /** Names no list passes: FUSHI's own and every adapter module's (envshape.ts `neverPassedFor`). */
  neverPassed: readonly RegExp[];
  /** fushid's own environment: the capture's base, and what sessions fall back to. */
  baseEnv?: NodeJS.ProcessEnv;
  home?: string;
  /** Tells the owner (once per failure streak); never with a value. */
  notify?: (text: string) => void;
  log?: (message: string) => void;
  run?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
  now?: () => Date;
  timeoutMs?: number;
  /** How often the shell's files are checked; default a minute. */
  checkEveryMs?: number;
}

/** The captured environment, kept current; `forSession` is what a session's process starts from. */
export class ShellEnv {
  readonly #o: ShellEnvOptions;
  #raw: Record<string, string> | undefined;
  #capturedAt: Date | undefined;
  #error: string | undefined;
  #told = false;
  #stamp = "";
  #shell = "";
  #stopTimer: (() => void) | undefined;
  #busy: Promise<void> | undefined;

  constructor(options: ShellEnvOptions) {
    this.#o = options;
  }

  get #base(): NodeJS.ProcessEnv {
    return this.#o.baseEnv ?? process.env;
  }

  /** The shell to run: `process.shell` (a name found on PATH, or a path), else `$SHELL`, else `/bin/zsh`. */
  shell(): string {
    const want = this.#o.config().shell;
    if (want?.startsWith("/")) return want;
    // A name is resolved once on fushid's PATH (./programs.ts), not looked up at each capture.
    if (want) return resolvedProgram(want, this.#base.PATH) ?? `/bin/${want}`;
    return this.#base.SHELL || "/bin/zsh";
  }

  /** Captures again when the shell or its files changed (or `force`); one capture at a time. */
  refresh(force = false): Promise<void> {
    if (this.#busy) return this.#busy;
    const shell = this.shell();
    const stamp = stamps(watchedFiles(this.#o.home ?? homedir()));
    if (!force && shell === this.#shell && stamp === this.#stamp) return Promise.resolve();
    this.#busy = this.#capture(shell, stamp).finally(() => {
      this.#busy = undefined;
    });
    return this.#busy;
  }

  async #capture(shell: string, stamp: string): Promise<void> {
    const run = this.#o.run ?? spawnProcess;
    const r = await run(captureArgv(shell), {
      env: { kind: "allowlist", extra: ["SHELL", "SSH_AUTH_SOCK", "LOGNAME", "__CF_USER_TEXT_ENCODING"] },
      secrets: this.#o.secrets(),
      baseEnv: this.#base,
      set: { TERM: "dumb" },
      timeoutMs: this.#o.timeoutMs ?? 15_000,
      capture: { bytes: 1_048_576 },
      stderrCapture: { bytes: 4096 },
    });
    const parsed = r.timedOut ? undefined : parseCapture(r.stdout.text);
    this.#shell = shell;
    this.#stamp = stamp;
    if (!parsed) {
      this.#error = r.timedOut
        ? `${shell} took longer than ${Math.round((this.#o.timeoutMs ?? 15_000) / 1000)} s`
        : r.error
          ? `${shell} could not start (${r.error})`
          : `${shell} printed no environment (exit ${r.exitCode ?? r.signal})`;
      this.#o.log?.(`shell env: ${this.#error}; the last good set stays`);
      if (!this.#told) {
        this.#told = true;
        this.#o.notify?.(
          `I couldn't read your shell's environment: ${this.#error}. Sessions keep ${this.#raw ? "the last good one" : "fushid's own minimal one"}. \`/fushi env\` shows what they get.`,
        );
      }
      return;
    }
    this.#raw = parsed;
    this.#capturedAt = (this.#o.now ?? (() => new Date()))();
    this.#error = undefined;
    this.#told = false;
  }

  /** Captures now, then checks the shell's files every minute. */
  start(): Promise<void> {
    this.stop();
    this.#stopTimer = every(this.#o.checkEveryMs ?? 60_000, () => this.refresh());
    return this.refresh(true);
  }

  stop(): void {
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }

  #filtered(pass?: readonly string[]): { passed: Record<string, string>; dropped: Dropped[] } | undefined {
    if (!this.#raw) return undefined;
    const rules = { ...this.#o.config().env, pass: pass ?? this.#o.pass?.() ?? [] };
    return filterEnv({ raw: this.#raw, secrets: this.#o.secrets(), rules, never: this.#o.neverPassed });
  }

  #path(shellPath: string | undefined): string | undefined {
    const configured = this.#o.config().path;
    if (configured && configured.length > 0) {
      const home = this.#o.home ?? homedir();
      return configured
        .map((p) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p))
        .join(":");
    }
    return shellPath;
  }

  /**
   * The environment a session's process starts from, and (coding) the names its allowlist policy keeps,
   * by the session's profile and mark (a tainted owner session gets fushid's basics, safeguards §4).
   * Undefined for a group session (fushid's own basics), and before any good capture without `process.path`.
   */
  forSession(
    profile: SessionKind,
    mark: ProfileMark,
  ): { env: Record<string, string>; names?: string[] } | undefined {
    const kind = profileDef(profile, mark).env;
    // fushid's basics for `basic`, and for a kind this doesn't know (the narrowest).
    if (kind !== "ownerMinusSecrets" && kind !== "ownerMinusCredentials" && kind !== "developer") {
      const path = this.#path(undefined);
      return path ? { env: { ...defined(this.#base), PATH: path } } : undefined;
    }
    // The kept owner with its credentials locked (owner decision 2026-12-13): nothing passed on purpose.
    const f = this.#filtered(kind === "ownerMinusCredentials" ? [] : undefined);
    const env: Record<string, string> = f ? { ...f.passed } : { ...defined(this.#base) };
    const path = this.#path(f?.passed.PATH ?? this.#base.PATH);
    if (path) env.PATH = path;
    if (!f && !this.#o.config().path?.length) return undefined;
    if (kind === "ownerMinusSecrets" || kind === "ownerMinusCredentials") return { env };
    // `developer`: the allowlist with the toolchains' names.
    const allow = [...CODING_ALLOW, ...this.#o.config().env.include];
    const picked: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (anyGlob(allow, k)) picked[k] = v;
    return { env: picked, names: Object.keys(picked) };
  }

  /** Names only: what each profile gets and what was dropped. */
  report(): EnvReport {
    const f = this.#filtered();
    // Each profile's clean session (a tainted owner session gets fushid's basics, as a group's), through the
    // same policy a session's process is built with (spawn.ts `buildEnv`), so what is listed is what passes.
    const clean = { outside: false };
    const pass = this.#o.pass?.() ?? [];
    const secrets = this.#o.secrets();
    const include = this.#o.config().env.include;
    const ownerEnv = this.forSession("owner", clean)?.env ?? defined(this.#base);
    const owner = Object.keys(
      buildEnv({ kind: "ownerMinusSecrets", pass, include, never: this.#o.neverPassed }, secrets, ownerEnv),
    ).sort();
    // A coding session's: its allowlist over the real values it starts from (as `sessionEnvPolicy` builds it).
    const codingFrom = this.forSession("coding", clean);
    const codingNames = codingFrom?.names ?? owner.filter((n) => anyGlob(CODING_ALLOW, n));
    const coding = Object.keys(
      buildEnv(
        {
          kind: "allowlist",
          extra: codingNames,
          credentials: { pass, include, never: this.#o.neverPassed },
        },
        secrets,
        codingFrom?.env ?? ownerEnv,
      ),
    )
      .filter((n) => codingNames.includes(n))
      .sort();
    const groupBase = this.forSession("group", clean)?.env ?? defined(this.#base);
    const group = Object.keys(groupBase)
      .filter((n) => BASIC_ENV.includes(n) || n.startsWith("LC_"))
      .sort();
    const r: EnvReport = {
      shell: this.#shell || this.shell(),
      profiles: { owner, coding, group },
      dropped: f?.dropped ?? [],
    };
    if (this.#capturedAt) r.capturedAt = this.#capturedAt.toISOString();
    if (this.#error) r.error = this.#error;
    return r;
  }
}

function defined(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

export { type Dropped, type EnvReport, envReportLines } from "./envreport.ts";
