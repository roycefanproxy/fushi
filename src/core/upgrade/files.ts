// The files an upgrade leaves outside the registry (upgrade walkthrough §2.7): the app folder's `current`
// and one-shot `next` symlinks, a slot's `.fushi-release.json`, and each upgrade's `state.json`, written
// atomically by whichever fushid runs. Nothing here needs to survive more than a rename: the launcher has
// no state, and `next` and `current` say everything.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** fushid's exit code for "restart requested" (EX_TEMPFAIL): launchd's KeepAlive starts it again. */
export const EXIT_RESTART = 75;

/** A slot's release file, written by `tools/deploy-live.sh prepare`. */
export const RELEASE_FILE = ".fushi-release.json";

export interface ReleaseInfo {
  /** The full commit. */
  commit: string;
  /** The version shown: the tag (`v0.3.0`); older slots, `git describe` of the commit. */
  describe: string;
  tag?: string;
  schema?: number | null;
  floor?: number | null;
  builtAt?: string;
}

/** The slot's release file, or undefined (a dev checkout, or an old worktree slot). */
export function readRelease(root: string): ReleaseInfo | undefined {
  try {
    const j = JSON.parse(readFileSync(join(root, RELEASE_FILE), "utf8")) as Partial<ReleaseInfo>;
    if (typeof j.commit !== "string" || !/^[0-9a-f]{40}$/.test(j.commit)) return undefined;
    return {
      commit: j.commit,
      describe: typeof j.describe === "string" && j.describe ? j.describe : j.commit.slice(0, 12),
      ...(typeof j.tag === "string" ? { tag: j.tag } : {}),
      ...(typeof j.schema === "number" ? { schema: j.schema } : {}),
      ...(typeof j.floor === "number" ? { floor: j.floor } : {}),
      ...(typeof j.builtAt === "string" ? { builtAt: j.builtAt } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Where a symlink in the app folder points (absolute), or undefined when it isn't there. */
export function linkTarget(appDir: string, name: "current" | "next" | "next.used"): string | undefined {
  try {
    const t = readlinkSync(join(appDir, name));
    return isAbsolute(t) ? t : resolve(appDir, t);
  } catch {
    return undefined;
  }
}

/** The same folder, symlinks resolved; the path itself when it doesn't exist. */
export function samePlace(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/** Points `name` at `target` atomically: a new symlink, then a rename onto the name. */
export function setLink(appDir: string, name: "current" | "next", target: string): void {
  mkdirSync(appDir, { recursive: true, mode: 0o700 });
  const tmp = join(appDir, `.${name}.new`);
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, join(appDir, name));
}

export function removeLink(appDir: string, name: "next"): void {
  rmSync(join(appDir, name), { force: true });
}

/**
 * The deploy lock (`app/.deploy.lock/pid`), one for chat and terminal: tools/deploy-live.sh holds it for
 * a prepare, a terminal switch and a restore. The pid holding it while that process lives; undefined when
 * free or stale.
 */
export function deployLockHolder(appDir: string): number | undefined {
  let pid: number;
  try {
    pid = Number(readFileSync(join(appDir, ".deploy.lock", "pid"), "utf8").trim());
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM" ? pid : undefined;
  }
}

export type SwitchState = "switching" | "trial" | "promoted" | "not_confirmed";

/** `~/.fushi/upgrades/<id>/state.json`. */
export interface UpgradeState {
  id: string;
  state: SwitchState;
  from: { commit: string; version: string; slot?: string };
  to: { tag: string; commit: string; version: string; slot: string };
  direction: "up" | "back";
  mode: "idle" | "now" | "terminal";
  switchedAt: string;
  /** The turns the switch interrupted ("coding "split the router"", "our DM"). */
  interrupted?: string[];
  trial?: { pid: number; startedAt: string; via?: "next" | "current" };
  promotedAt?: string;
  downMs?: number;
  reason?: string;
  reportedAt?: string;
  /**
   * Why fushid is restarting, written by what restarts it: `switch` by a switch (chat or terminal) just
   * before its shutdown, `gave_up` by a trial giving up. The next start takes it once (`restartSeenAt`), so
   * only the restart right after it is named for the upgrade in the resume note (§2.9).
   */
  restart?: "switch" | "gave_up";
  restartSeenAt?: string;
}

export const upgradesDir = (home: string): string => join(home, "upgrades");
export const stateFile = (home: string, id: string): string => join(upgradesDir(home), id, "state.json");

export function readState(home: string, id: string): UpgradeState | undefined {
  try {
    const s = JSON.parse(readFileSync(stateFile(home, id), "utf8")) as UpgradeState;
    return typeof s.id === "string" && typeof s.state === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Written to a temp file and renamed: a crash leaves the old state or the new one, never half of one. */
export function writeState(home: string, s: UpgradeState): void {
  const dir = join(upgradesDir(home), s.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stateFile(home, s.id);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Every upgrade's state, newest switch first. */
export function listStates(home: string): UpgradeState[] {
  const dir = upgradesDir(home);
  if (!existsSync(dir)) return [];
  const out: UpgradeState[] = [];
  for (const id of readdirSync(dir)) {
    const s = readState(home, id);
    if (s) out.push(s);
  }
  return out.sort((a, b) => b.switchedAt.localeCompare(a.switchedAt) || b.id.localeCompare(a.id));
}

/** The newest switch nobody has reported yet. */
export function unreportedState(home: string): UpgradeState | undefined {
  const s = listStates(home)[0];
  return s && !s.reportedAt ? s : undefined;
}
