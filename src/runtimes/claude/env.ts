// Session environments (T7; behind the runtime port since T20): what the Claude Code process of a session
// gets. Owner sessions get the owner's environment minus the T3 blocklist (`ownerMinusSecrets`), group
// sessions the basics only (`allowlist`), coding sessions the basics plus the SSH agent and toolchain
// variables (T12 Q6), `$TMPDIR` their scratch. Every session gets FUSHI's own Claude Code config folder as
// `CLAUDE_CONFIG_DIR`, so its login, settings and transcripts never mix with the owner's `~/.claude`,
// session-state events (`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`, whose `idle` ends a turn), the Bash time
// limit (`BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`, persona `sessions.bashTimeoutSeconds.<profile>`;
// the guard caps each call's `timeout` too), its run's tag (`FUSHI_RUN`, src/core/process/tree.ts: every
// process the CLI starts inherits it, and fushid sweeps by it), and never gets
// `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`, which would redo an interrupted turn on resume.
//
// The process is started by `claudeCodeSpawner`, the Agent SDK's `spawnClaudeCodeProcess`, through the
// shared spawn helper: own process group, argv only. The SDK hands it an environment built from
// `Options.env` plus its own variables; the spawner keeps the policy's environment and takes from the SDK
// only the variables it adds that name the SDK or Claude Code itself (`CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK*`),
// minus the stripped ones, with the blocklist applied last.
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { withDeveloperTools } from "../../core/process/devtools.ts";
import {
  type EnvPolicy,
  type StreamingChild,
  spawnStreaming,
  streamingEnv,
} from "../../core/process/spawn.ts";
import { RUN_VAR } from "../../core/process/tree.ts";
import type { SessionProfile } from "../../core/registry/index.ts";
import type { Secrets } from "../../core/secrets/file.ts";
import { type KeepSpec, type ProfileMark, profileDef } from "../../core/sessions/profile-registry.ts";

/** Never passed to a session: a resume would redo the turn a stop interrupted. */
export const STRIPPED_SESSION_ENV: readonly string[] = ["CLAUDE_CODE_RESUME_INTERRUPTED_TURN"];

/** Variables the SDK may add for its own process, kept when they are not in the policy's environment. */
const SDK_OWN = /^(?:CLAUDE_CODE_[A-Z0-9_]+|CLAUDE_AGENT_SDK[A-Z0-9_]*)$/;

/**
 * What a coding session gets beyond the basics (T12 Q6, a stripped environment): the SSH agent for `git
 * push`, and toolchain variables. No credentialed CLI's token variables, so raw credentialed CLIs don't work
 * there (internal data comes only through the packs' typed tools).
 */
export const CODING_ENV: readonly string[] = [
  "SSH_AUTH_SOCK",
  "SHELL",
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

/**
 * The policy for a session's environment, by its profile and mark (the tainted owner's: fushid's basics,
 * safeguards §4). `extra`: a coding session's names beyond CODING_ENV (T16: the shell's `GO*`, `*PROXY`,
 * `include`).
 */
export function sessionEnvPolicy(
  profile: SessionProfile,
  mark: ProfileMark,
  never: readonly RegExp[],
  extra: readonly string[] = [],
  pass: readonly string[] = [],
  include: readonly string[] = [],
): EnvPolicy {
  const env = profileDef(profile, mark).env;
  switch (env) {
    case "ownerMinusSecrets":
      // Safeguards §3 (owner decision 2026-11-20): credential-shaped names stripped, but those passed.
      return { kind: "ownerMinusSecrets", pass, include, never };
    case "ownerMinusCredentials":
      // The kept owner with its credentials locked (owner decision 2026-12-13): the owner's environment,
      // every credential-shaped name stripped, those the owner passes on purpose too.
      return { kind: "ownerMinusSecrets", pass: [], include, never };
    case "developer":
      return {
        kind: "allowlist",
        extra: [...new Set([...CODING_ENV, ...extra])],
        credentials: { pass, include, never },
      };
    case "basic":
      return { kind: "allowlist", credentials: { pass: [], never } };
    default: {
      // A kind this doesn't know gets fushid's basics, the narrowest.
      const _unknown: never = env;
      return { kind: "allowlist" };
    }
  }
}

export interface SessionEnvOptions {
  profile: SessionProfile;
  /** The session's outside-content mark as its process starts: it picks the profile's variant. */
  outside: boolean;
  /** The owner's `keep` for this session (owner decision 2026-12-13): the kept owner once marked. */
  keep?: KeepSpec;
  secrets: Secrets;
  claudeConfigDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** A coding session's allowlist beyond CODING_ENV (T16: from the owner's shell, src/core/process/shellenv.ts). */
  extra?: readonly string[];
  /** `sessions.env.pass`: exact names passed though their name looks like a credential (owner sessions). */
  pass?: readonly string[];
  /** `process.env.include`: names or globs whose value is kept though it looks secret (never a name's shape). */
  include?: readonly string[];
  /** Names no list passes: FUSHI's own and every adapter module's (envshape.ts `neverPassedFor`). */
  never: readonly RegExp[];
  /** A Bash command's wall-clock limit (persona `sessions.bashTimeoutSeconds.<profile>`), in milliseconds. */
  bashTimeoutMs?: number;
  /** The session's `$TMPDIR` (a coding session's scratch folder, T12 G7). */
  tmpdir?: string;
  /** The run's tag, set as `FUSHI_RUN` (src/core/process/tree.ts `RUN_VAR`). */
  run?: string;
  /**
   * The root of the CLI's own temp folder (`CLAUDE_CODE_TMPDIR`): the session's scratch. The CLI's Bash
   * sets `$TMPDIR` to `<root>/claude-<uid>` whatever the process was given, so without this every session
   * shared `/tmp/claude-<uid>` (src/core/sessions/profiles.ts `bashTmpdir`).
   */
  cliTmpRoot?: string;
  /**
   * A restricted coding session (safeguards §2.3): its sandbox can't read the owner's home, so the tools'
   * configs there are pointed away: git's global config and npm's user config at `/dev/null`, and
   * `XDG_CONFIG_HOME` at this folder in its scratch. Otherwise each read is a warning (`~/.gitconfig`, git's
   * `~/.config/git/ignore`, pnpm's `~/.npmrc`), though the command still works.
   */
  configHome?: string;
  /**
   * A restricted coding session (safeguards §2.3): the real developer tool folders, put just before
   * `/usr/bin` on its PATH so no xcrun shim runs (src/core/process/devtools.ts).
   */
  devToolDirs?: readonly string[];
}

/** What every session's Claude Code process is set: its config folder, the Bash time limit, its run's tag. */
function ownVariables(o: SessionEnvOptions): Record<string, string> {
  // `session_state_changed`: its `idle` is the CLI's own word that a turn is over, background work and
  // the continuation it wakes included (the session manager ends a turn on it).
  const set: Record<string, string> = {
    CLAUDE_CONFIG_DIR: o.claudeConfigDir,
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
  };
  if (o.bashTimeoutMs !== undefined) {
    set.BASH_DEFAULT_TIMEOUT_MS = String(o.bashTimeoutMs);
    set.BASH_MAX_TIMEOUT_MS = String(o.bashTimeoutMs);
  }
  if (o.tmpdir !== undefined) set.TMPDIR = o.tmpdir;
  if (o.run !== undefined) set[RUN_VAR] = o.run;
  if (o.cliTmpRoot !== undefined) set.CLAUDE_CODE_TMPDIR = o.cliTmpRoot;
  if (o.configHome !== undefined) {
    set.GIT_CONFIG_GLOBAL = "/dev/null";
    set.npm_config_userconfig = "/dev/null";
    set.XDG_CONFIG_HOME = o.configHome;
  }
  return set;
}

/**
 * `Options.env` for a session: its policy, `CLAUDE_CONFIG_DIR`, the Bash time limit, the resume variable
 * stripped, the blocklist.
 */
export function sessionEnv(o: SessionEnvOptions): Record<string, string> {
  const env = streamingEnv({
    env: sessionEnvPolicy(
      o.profile,
      { outside: o.outside, ...(o.keep ? { keep: o.keep } : {}) },
      o.never,
      o.extra,
      o.pass,
      o.include,
    ),
    secrets: o.secrets,
    ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
    set: ownVariables(o),
    strip: STRIPPED_SESSION_ENV,
  });
  if (o.devToolDirs?.length && env.PATH !== undefined) env.PATH = withDeveloperTools(env.PATH, o.devToolDirs);
  return env;
}

export interface SpawnerOptions extends SessionEnvOptions {
  /** Told the new process group, so a stop can SIGKILL it and a restart can clean it up. */
  onSpawn?: (child: StreamingChild) => void;
  onStderr?: (text: string) => void;
  killGraceMs?: number;
}

/** Backs `Options.spawnClaudeCodeProcess`: the shared spawn helper with the session's policy. */
export function claudeCodeSpawner(o: SpawnerOptions): (options: SpawnOptions) => SpawnedProcess {
  return (sdk) => {
    const policyEnv = sessionEnv(o);
    const set = ownVariables(o);
    for (const [k, v] of Object.entries(sdk.env)) {
      if (v === undefined || k in policyEnv || !SDK_OWN.test(k)) continue;
      set[k] = v;
    }
    const child = spawnStreaming([sdk.command, ...sdk.args], {
      env: sessionEnvPolicy(
        o.profile,
        { outside: o.outside, ...(o.keep ? { keep: o.keep } : {}) },
        o.never,
        o.extra,
        o.pass,
        o.include,
      ),
      secrets: o.secrets,
      ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
      set,
      strip: STRIPPED_SESSION_ENV,
      ...(sdk.cwd === undefined ? {} : { cwd: sdk.cwd }),
      signal: sdk.signal,
      ...(o.killGraceMs === undefined ? {} : { killGraceMs: o.killGraceMs }),
      ...(o.onStderr ? { onStderr: o.onStderr } : {}),
    });
    o.onSpawn?.(child);
    return child;
  };
}
