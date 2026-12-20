// The session manager's environment (manager.ts): a session's folders and shell `$TMPDIR`, a coding
// session's place, the hosts its sandbox allows, and what its process starts from. Each takes the manager's
// options as the narrow slice below, and the owner's home folder where it needs it.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { hostFloor } from "../network/hosts.ts";
import { getSession, layoutAt, type SessionProfile } from "../registry/index.ts";
import { otherWorktreeAdmins, ownWorktreeAdmin } from "./manager-helpers.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { type ProfileMark, profileDef } from "./profile-registry.ts";
import { bashTmpdir, type CodingPlace, type FilesystemInput } from "./profiles.ts";

/** What the environment functions read of the manager's options. */
export type EnvOptions = Pick<
  SessionManagerOptions,
  | "paths"
  | "repos"
  | "db"
  | "coding"
  | "persona"
  | "networkHosts"
  | "networkFloor"
  | "sessionEnv"
  | "baseEnv"
  | "packDirs"
  | "writeGrants"
>;

export function sessionHosts(
  o: EnvOptions,
  home: string,
  lives: ReadonlyMap<string, Live>,
  sessionId: string,
): readonly string[] {
  const base = o.networkHosts?.(sessionId) ?? o.persona.sessions.internalHosts;
  const live = lives.get(sessionId);
  const coding = live?.coding ?? (live ? undefined : codingOf(o, home, sessionId));
  if (!coding) return base;
  // T12 Q6: a coding session reaches the internal hosts, the doc hosts and its repo's own hosts only.
  return [
    ...new Set([
      ...base,
      ...(o.coding?.docHosts() ?? o.persona.sessions.docHosts),
      ...(o.coding?.repoHosts(coding.repoId) ?? []),
    ]),
  ];
}

/**
 * What a session's sandbox network gets (safeguards §3 network floor): its hosts' private ones, and the
 * multi-tenant ones it denies. Multi-tenant and unclassified hosts stay reachable only through pack tools
 * and fushid's own tools (each its own per-call proxy); the risk check still counts every internal host as
 * inside your organisation.
 */
export function sandboxHosts(
  o: EnvOptions,
  home: string,
  lives: ReadonlyMap<string, Live>,
  sessionId: string,
): { allowed: string[]; denied: string[] } {
  const hosts = sessionHosts(o, home, lives, sessionId);
  return (
    o.networkFloor?.(sessionId, hosts) ??
    (({ allowed, denied }) => ({ allowed, denied }))(hostFloor(hosts, o.persona.sessions.hostKinds))
  );
}

/**
 * The network floor for `run_checks` (S2): ONLY the repo's own `hosts` (package mirrors, filtered through
 * the network floor so only private hosts are allowed and multi-tenant/credentialed ones denied) — never
 * `internalHosts` or `docHosts`.
 */
export function checkSandboxHosts(
  o: EnvOptions,
  sessionId: string,
  repoId: string,
): { allowed: string[]; denied: string[] } {
  const repo = o.repos().find((r) => r.id === repoId);
  const hosts = [...new Set(o.coding?.repoHosts(repoId) ?? repo?.hosts ?? [])];
  return (
    o.networkFloor?.(sessionId, hosts) ??
    (({ allowed, denied }) => ({ allowed, denied }))(hostFloor(hosts, o.persona.sessions.hostKinds))
  );
}

export function codingOf(o: EnvOptions, home: string, sessionId: string): CodingPlace | undefined {
  const row = getSession(o.db, sessionId);
  if (!row || profileDef(row.profile).kind !== "coding" || !row.repoId || !row.worktreePath) return undefined;
  try {
    return codingPlace(o, home, row.repoId, row.worktreePath, sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Makes the session's shell `$TMPDIR` (profiles.ts `bashTmpdir`). Its root sits in the shared `/tmp`, so it
 * must be a real folder of this user's, private (another user could have made it first): refused otherwise.
 */
export function shellTmp(o: EnvOptions, scratch: string): string {
  const root = o.paths.shellTmpDir;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  const uid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== undefined && st.uid !== uid))
    throw new Error(`${root} isn't a folder of this user's: refusing it as the sessions' shell temp root`);
  if ((st.mode & 0o077) !== 0) chmodSync(root, 0o700);
  const dir = bashTmpdir(o.paths, scratch);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * A coding session's held copy of its repo memory (clean writers step 4): beside its scratch folder, in the
 * session's own folder, which no other session writes.
 */
export function heldMemoryDir(o: Pick<EnvOptions, "paths">, sessionId: string): string {
  return join(o.paths.sessionsDir, sessionId, "memory");
}

export function sessionDirs(o: EnvOptions, sessionId: string): { scratch: string; emptyCwd: string } {
  const base = join(o.paths.sessionsDir, sessionId);
  return { scratch: join(base, "tmp"), emptyCwd: join(base, "cwd") };
}

/**
 * A coding session's place from its tree's row: a clone-layout tree (repo-clones.md Q1) writes only itself
 * (its own `.git` included, minus its config, hooks, info and alternates); a checkout-layout worktree from
 * before the move (Q5) writes the owner's `.git` as T12 did, and may finish after the repo moved.
 */
export function codingPlace(
  o: EnvOptions,
  _home: string,
  repoId: string,
  worktree: string,
  sessionId?: string,
): CodingPlace {
  const repo = o.repos().find((r) => r.id === repoId);
  const layout = layoutAt(o.db, worktree);
  const allowed = repo?.allow === "code" || (layout === "checkout" && repo?.legacyCode === true);
  if (!repo || !allowed) throw new Error(`repo ${repoId} is not registered for coding`);
  const gitDir = layout === "clone" ? join(worktree, ".git") : (repo.ownerGitDir ?? repo.gitDir);
  const checkout = repo.checkout;
  const ownAdmin = layout === "checkout" ? ownWorktreeAdmin(worktree) : undefined;
  return {
    repoId,
    worktree,
    layout,
    gitDir,
    ...(checkout ? { checkout } : {}),
    memoryDir: repo.memoryDir,
    // Clean writers step 4: a marked session's held copy of its repo memory, in its own folder.
    ...(sessionId !== undefined ? { heldMemoryDir: heldMemoryDir(o, sessionId) } : {}),
    writable: o.coding?.repoWritable(repoId) ?? repo.writable ?? [],
    otherAdmins: layout === "checkout" ? otherWorktreeAdmins(gitDir, worktree) : [],
    ...(ownAdmin ? { ownAdmin } : {}),
    // Safeguards §2.3: the session reads only its own places unless the repo is marked `readsHome`.
    ...(repo.readsHome === true ? { readsHome: true } : {}),
    ...(repo.readable?.length ? { readable: repo.readable } : {}),
  };
}

/**
 * The Bash time limit for a session's Claude Code process, from the persona config key the profile reads
 * (`keys.bashTimeout`); none for a profile without Bash (a group).
 */
export function bashLimit(o: EnvOptions, profile: SessionProfile): { bashTimeoutMs?: number } {
  const key = profileDef(profile).keys.bashTimeout;
  return key === undefined ? {} : { bashTimeoutMs: o.persona.sessions.bashTimeoutSeconds[key] * 1000 };
}

/**
 * The session's mark now, as the definition lookup takes it (safeguards §4): its outside-content mark, with
 * the owner's `sessions.ownerDm.whenMarked: keep` where it applies (`Live.keep`, owner decision 2026-12-13).
 */
export function markNow(live: Pick<Live, "integrity" | "keep">): ProfileMark {
  return { outside: live.integrity.outside, ...(live.keep ? { keep: live.keep } : {}) };
}

/** What the sandbox's filesystem lists of a session are built from (the guard's file scope uses the same). */
export function fsInput(
  o: EnvOptions,
  profile: SessionProfile,
  mark: ProfileMark,
  sessionId: string,
  coding: CodingPlace | undefined,
  home: string,
): FilesystemInput {
  return {
    profile,
    outside: mark.outside,
    ...(mark.keep ? { keep: mark.keep } : {}),
    paths: o.paths,
    scratch: sessionDirs(o, sessionId).scratch,
    ...(coding ? { coding } : {}),
    ...sessionTmpdir(o),
    ...(o.packDirs ? { packDirs: o.packDirs() } : {}),
    ...trustedOf(o, home),
    ...writeGrantsOf(o, profile, mark, sessionId),
  };
}

/**
 * The owner's trusted folders (safeguards §4, `sessions.trustedFolders`), expanded: `~/` is the owner's
 * home. One that holds FUSHI's runtime home, or lies inside it, is left out (the schema checks the rest).
 */
export function trustedFolders(o: Pick<EnvOptions, "persona" | "paths">, home: string): string[] {
  const rt = resolve(o.paths.home);
  const inside = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
  return (o.persona.sessions.trustedFolders ?? [])
    .map((f) => resolve(f.startsWith("~/") ? join(home, f.slice(2)) : f))
    .filter((f) => f !== resolve(home) && !inside(f, rt) && !inside(rt, f));
}

/** `trusted` for a session's sandbox lists, when the owner trusts any folder. */
export function trustedOf(o: Pick<EnvOptions, "persona" | "paths">, home: string): { trusted?: string[] } {
  const t = trustedFolders(o, home);
  return t.length > 0 ? { trusted: t } : {};
}

/**
 * A session's write grants (src/core/grants), for its sandbox lists: for a profile that takes them (owner),
 * and none once its mark picks a variant that pauses them (the tainted owner, safeguards §4: the sandbox,
 * the risk check's workspace, the guard's file scope and the grant apply all read this).
 */
export function writeGrantsOf(
  o: Pick<EnvOptions, "writeGrants">,
  profile: SessionProfile,
  mark: ProfileMark,
  sessionId: string,
): { grants?: string[] } {
  if (!profileDef(profile, mark).sandbox.grants || !o.writeGrants) return {};
  return { grants: o.writeGrants.folders(sessionId) };
}

/**
 * T16: the base a session's process starts from: the owner's shell (filtered) or fushid's own, by the
 * session's profile and mark (a tainted owner session's: fushid's basics).
 */
export function processEnv(
  o: EnvOptions,
  profile: SessionProfile,
  mark: ProfileMark,
): { baseEnv?: NodeJS.ProcessEnv; extra?: readonly string[] } {
  const fromShell = o.sessionEnv?.(profile, mark);
  if (fromShell) return { baseEnv: fromShell.env, ...(fromShell.names ? { extra: fromShell.names } : {}) };
  return o.baseEnv ? { baseEnv: o.baseEnv } : {};
}

/** The sessions' `$TMPDIR` (their environment comes from the same base). */
export function sessionTmpdir(o: EnvOptions): { tmpdir?: string } {
  const tmpdir = (o.baseEnv ?? process.env).TMPDIR;
  return tmpdir ? { tmpdir } : {};
}
