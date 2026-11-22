// Loads and validates persona config (T3): the persona folder, its ACL, its config and the repo registry.
// Anything missing or invalid fails closed at startup; a bad ACL edit later keeps the last good ACL.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import {
  type Acl,
  aclSchema,
  PERSONA_ID,
  PersonaConfig,
  type RepoEntry,
  RepoRegistry,
  type ResolvedRepo,
} from "./schema.ts";
import { ACL_FILE, CONFIG_FILE, type VersionedFile, versionProblem } from "./version.ts";

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Where everything lives in the runtime home (`~/.fushi/` by default, `FUSHI_HOME` to override). */
export interface Paths {
  home: string;
  persona: string;
  /** `personas/<persona>/`: CLAUDE.md, the ACL, memory, repo memory, session scratch. */
  personaDir: string;
  claudeMd: string;
  aclFile: string;
  /** `personas/<persona>/config.yaml`: optional persona settings (PersonaConfig). */
  personaConfigFile: string;
  memoryDir: string;
  reposFile: string;
  secretsDir: string;
  secretsFile: string;
  /** Holds the registry (one sqlite file per persona); folder 0700. */
  registryDir: string;
  registryFile: string;
  /** Holds the console socket (T2); folder 0700. */
  runDir: string;
  /** The console socket, `run/fushid.sock`; socket 0600. */
  socketFile: string;
  /**
   * FUSHI's own Claude Code config folder, `claude/` (`CLAUDE_CONFIG_DIR` of every session): its login,
   * settings and session transcripts, kept apart from the owner's `~/.claude`. One `claude login` there.
   */
  claudeConfigDir: string;
  /** `personas/<persona>/sessions/`: one folder per session (scratch, and a group session's empty cwd). */
  sessionsDir: string;
  /**
   * The root of each session's shell `$TMPDIR` (src/core/sessions/profiles.ts `bashTmpdir`): `/tmp/fushi-<uid>`
   * for the default home, so the Unix sockets a session's tests make stay under macOS's 104-byte limit;
   * `<home>/shell-tmp` for any other home (tests, a custom FUSHI_HOME).
   */
  shellTmpDir: string;
  /** The persona's skills (`personas/<persona>/.claude/skills`), read by owner sessions as project settings. */
  personaClaudeDir: string;
  /** `logs/`: the files launchd writes fushid's output to (T16), rotated by fushid; folder 0700. */
  logsDir: string;
  /** `app/`: the code, one slot per commit and `current`, the live one (T16, `tools/deploy-live.sh`). */
  appDir: string;
  /** `backups/`: registry backups taken by a deploy (T16). */
  backupsDir: string;
  /**
   * `releases/`: the last scan of FUSHI's GitHub releases and the verified downloads kept for an install
   * while GitHub can't be reached (upgrade walkthrough §2.7); on every session's floor.
   */
  releasesDir: string;
  /**
   * `sources/`: pinned, immutable snapshots of skill and tool-script sources (`<id>@<commit>/`), written by
   * fushid from git objects only; on the floor (no session writes it).
   */
  sourcesDir: string;
  /**
   * `repos/`: FUSHI's own clone of each registered repo with a `remote` (`<id>`, bare), fetched by fushid
   * only (walkthrough repo-clones.md §2.2); on every session's floor.
   */
  reposDir: string;
  /** `worktrees/`: the coding trees, `<id>/<name>`, each a clone borrowing objects from `repos/<id>` (Q1). */
  worktreesDir: string;
  /**
   * `caches/`: each repo's package caches and stores (`<id>/`), written only by fushid's setup steps
   * (src/core/workspace/setup.ts); on every session's floor.
   */
  cachesDir: string;
  /** `personas/<persona>/lock.yaml`: the pinned commit per source and the skills per session kind. */
  lockFile: string;
  /**
   * `evals/` (T17): the eval suite's captures, cases, live recordings and runs; folders 0700, files 0600,
   * on the floor (no session writes it; group sessions can't read it).
   */
  evalsDir: string;
}

export function resolvePaths(home = defaultHome(), persona = "fushi"): Paths {
  if (!PERSONA_ID.test(persona)) throw new ConfigError(`invalid persona id "${persona}"`);
  const personaDir = join(home, "personas", persona);
  const secretsDir = join(home, "secrets");
  const registryDir = join(home, "registry");
  return {
    home,
    persona,
    personaDir,
    claudeMd: join(personaDir, "CLAUDE.md"),
    aclFile: join(personaDir, "acl.yaml"),
    personaConfigFile: join(personaDir, "config.yaml"),
    memoryDir: join(personaDir, "memory"),
    reposFile: join(home, "repos.yaml"),
    secretsDir,
    secretsFile: join(secretsDir, `${persona}.env`),
    registryDir,
    registryFile: join(registryDir, `${persona}.sqlite`),
    runDir: join(home, "run"),
    socketFile: join(home, "run", "fushid.sock"),
    claudeConfigDir: join(home, "claude"),
    sessionsDir: join(personaDir, "sessions"),
    shellTmpDir:
      home === join(homedir(), ".fushi")
        ? `/tmp/fushi-${process.getuid?.() ?? "user"}`
        : join(home, "shell-tmp"),
    personaClaudeDir: join(personaDir, ".claude"),
    logsDir: join(home, "logs"),
    appDir: join(home, "app"),
    backupsDir: join(home, "backups"),
    releasesDir: join(home, "releases"),
    sourcesDir: join(home, "sources"),
    reposDir: join(home, "repos"),
    worktreesDir: join(home, "worktrees"),
    cachesDir: join(home, "caches"),
    lockFile: join(personaDir, "lock.yaml"),
    evalsDir: join(home, "evals"),
  };
}

export function defaultHome(): string {
  return process.env.FUSHI_HOME ?? join(homedir(), ".fushi");
}

export interface LoadOptions {
  /** Adapter prefixes an internal ID may carry: the names in fushid's module map. */
  adapters: readonly string[];
  /** Called when an edited ACL is invalid and the last good one stays in force. */
  onAclInvalid?: (err: ConfigError) => void;
}

export interface LoadedConfig {
  paths: Paths;
  /** The ACL as loaded at startup. */
  acl: Acl;
  /** The live ACL: re-read when the file changes, last good version kept on a bad edit. */
  aclSource: AclSource;
  /** The persona config as loaded at startup, defaults filled. */
  persona: PersonaConfig;
  repos: { repos: ResolvedRepo[] };
}

export function loadConfig(paths: Paths, options: LoadOptions): LoadedConfig {
  if (!isDirectory(paths.personaDir)) throw new ConfigError(`missing persona folder: ${paths.personaDir}`);
  const aclSource = new AclSource(paths.aclFile, options);
  const raw = parseFile(paths.reposFile, RepoRegistry, false) ?? RepoRegistry.parse({});
  const persona =
    parseFile(paths.personaConfigFile, PersonaConfig, false, CONFIG_FILE) ?? PersonaConfig.parse({});
  return {
    paths,
    acl: aclSource.current(),
    aclSource,
    persona,
    repos: { repos: resolveRepos(raw, paths) },
  };
}

function resolveRepos(raw: RepoRegistry, paths: Paths): ResolvedRepo[] {
  return raw.repos.map((r) => resolveRepo(r, paths));
}

/**
 * One registry entry with its paths absolute and its defaults filled; throws ConfigError on a bad path. The
 * read path is the clone's until RepoSource learns its state (src/core/workspace/repos.ts): a legacy `gitDir`
 * where there is one.
 */
export function resolveRepo(
  r: RepoEntry,
  paths: Pick<Paths, "persona" | "personaDir"> & Partial<Pick<Paths, "reposDir" | "worktreesDir">>,
): ResolvedRepo {
  const legacyGitDir = r.gitDir === undefined ? undefined : absolutePath(r.gitDir, `repo ${r.id} gitDir`);
  const checkout =
    r.checkout !== undefined
      ? absolutePath(r.checkout, `repo ${r.id} checkout`)
      : legacyGitDir !== undefined
        ? dirname(legacyGitDir)
        : undefined;
  const remote = r.remote?.startsWith("~/") ? absolutePath(r.remote, `repo ${r.id} remote`) : r.remote;
  const clonePath = remote !== undefined && paths.reposDir ? join(paths.reposDir, r.id) : undefined;
  // A legacy entry's `worktreeDir` is only for its coding trees (an `allow: read` entry has none): left out,
  // they'd go where a clone's do.
  const worktreeDir =
    remote !== undefined && paths.worktreesDir
      ? join(paths.worktreesDir, r.id)
      : r.worktreeDir !== undefined
        ? absolutePath(r.worktreeDir, `repo ${r.id} worktreeDir`)
        : paths.worktreesDir
          ? join(paths.worktreesDir, r.id)
          : undefined;
  if (worktreeDir === undefined) throw new ConfigError(`repo ${r.id} has no worktree folder`);
  const gitDir = legacyGitDir ?? clonePath;
  if (gitDir === undefined) throw new ConfigError(`repo ${r.id} has no .git to read`);
  const ownerGitDir = legacyGitDir ?? (checkout !== undefined ? join(checkout, ".git") : undefined);
  const { checkout: _checkout, gitDir: _gitDir, worktreeDir: _worktreeDir, remote: _remote, ...rest } = r;
  return {
    ...rest,
    name: r.name ?? r.id,
    ...(remote !== undefined ? { remote } : {}),
    gitDir,
    worktreeDir,
    ...(checkout !== undefined ? { checkout } : {}),
    ...(legacyGitDir !== undefined ? { legacyGitDir } : {}),
    ...(ownerGitDir !== undefined ? { ownerGitDir } : {}),
    ...(clonePath !== undefined ? { clone: { path: clonePath, state: undefined } } : {}),
    branchPrefix: r.branchPrefix ?? `${paths.persona}/`,
    worktreeName: r.worktreeName ?? "{prefix}-{subject}",
    writable: r.writable.map((w) => absolutePath(w, `repo ${r.id} writable`)),
    ...(r.readable ? { readable: r.readable.map((w) => absolutePath(w, `repo ${r.id} readable`)) } : {}),
    memoryDir: join(paths.personaDir, "repos", r.id, "memory"),
  };
}

/** `~/…` expanded; anything else must be absolute (ConfigError otherwise). */
export function absolutePath(p: string, what: string): string {
  const expanded = p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  if (!isAbsolute(expanded)) throw new ConfigError(`${what} must be absolute or start with ~/: ${p}`);
  return resolve(expanded);
}

/**
 * The ACL file, kept in memory. `current()` checks the file's stamp (mtime, size, inode) on every call,
 * so each event sees the latest valid ACL; an invalid or missing file keeps the last good version.
 */
export class AclSource {
  readonly file: string;
  readonly #schema: ReturnType<typeof aclSchema>;
  readonly #onInvalid: ((err: ConfigError) => void) | undefined;
  #acl: Acl;
  #stamp: string;
  #badStamp: string | undefined;

  /** Throws ConfigError when there is no valid ACL: startup fails closed. */
  constructor(file: string, options: LoadOptions) {
    this.file = file;
    this.#schema = aclSchema(options.adapters);
    this.#onInvalid = options.onAclInvalid;
    this.#stamp = stampOf(file);
    this.#acl = this.#read();
  }

  current(): Acl {
    const stamp = stampOf(this.file);
    if (stamp === this.#stamp || stamp === this.#badStamp) return this.#acl;
    try {
      this.#acl = this.#read();
      this.#stamp = stamp;
      this.#badStamp = undefined;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      this.#badStamp = stamp;
      // fushid DMs the owner from this callback (src/daemon/main.ts).
      this.#onInvalid?.(err);
    }
    return this.#acl;
  }

  #read(): Acl {
    const acl = parseFile(this.file, this.#schema, true, ACL_FILE);
    if (!acl) throw new ConfigError(`missing ACL file: ${this.file}`);
    return acl;
  }
}

/** A file's stamp (mtime, size, inode), `missing` when it isn't there: what live reloads compare. */
export function stampOf(file: string): string {
  try {
    const s = statSync(file, { bigint: true });
    return `${s.mtimeNs}:${s.size}:${s.ino}`;
  } catch {
    return "missing";
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A YAML file checked with `schema`; undefined when it doesn't exist and isn't `required`. With `version`
 * (config.yaml, acl.yaml), its `schemaVersion` is checked first: a version this code doesn't read is refused
 * by name, before the schema could refuse one of that version's own keys.
 */
export function parseFile<T>(
  file: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: unknown } },
  required: boolean,
  version?: VersionedFile,
): T | undefined {
  if (!existsSync(file)) {
    if (required) throw new ConfigError(`missing config file: ${file}`);
    return undefined;
  }
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot parse ${file}: ${(err as Error).message}`);
  }
  const problem = version ? versionProblem(raw, version, file) : undefined;
  if (problem) throw new ConfigError(problem);
  const result = schema.safeParse(raw);
  if (!result.success) throw new ConfigError(`invalid ${file}: ${String(result.error)}`);
  return result.data;
}

/**
 * The persona config file, re-read when its stamp changes (T12 Q6: `sessions.docHosts` is owner-maintained
 * and live). An invalid edit keeps the last good version and is reported once per stamp.
 */
export class PersonaConfigSource {
  readonly file: string;
  readonly #onInvalid: ((err: ConfigError) => void) | undefined;
  #config: PersonaConfig;
  #stamp: string;
  #badStamp: string | undefined;

  constructor(file: string, initial: PersonaConfig, onInvalid?: (err: ConfigError) => void) {
    this.file = file;
    this.#config = initial;
    this.#stamp = stampOf(file);
    this.#onInvalid = onInvalid;
  }

  current(): PersonaConfig {
    const stamp = stampOf(this.file);
    if (stamp === this.#stamp || stamp === this.#badStamp) return this.#config;
    try {
      this.#config = parseFile(this.file, PersonaConfig, false, CONFIG_FILE) ?? PersonaConfig.parse({});
      this.#stamp = stamp;
      this.#badStamp = undefined;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      this.#badStamp = stamp;
      this.#onInvalid?.(err);
    }
    return this.#config;
  }
}
