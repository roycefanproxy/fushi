// What upgrades keep of GitHub under `~/.fushi/releases/` (upgrade walkthrough §2.3, §2.7, journey l): the last
// successful scan (`scan.json`: every `v*` tag, its tag object's message and commit, whether that commit
// is on main, and its GitHub Release's state), and the kept downloads (`<commit>.tar.gz` with
// `<commit>.json`, its sha256 in it), bounded to the live version's, the previous one's and the newest one's
// (and the one just downloaded). The folder is on every session's floor: only fushid and its prepare write
// it. Every file is written to a temp name and renamed.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linkTarget, listStates, readRelease } from "./files.ts";
import { compareSemver, parseSemver } from "./semver.ts";

export const releasesDir = (home: string): string => join(home, "releases");

/** One tag as the last scan saw it. */
export interface ScanTag {
  tag: string;
  /** What the ref points at: the tag object (annotated) or the commit (lightweight). */
  object: string;
  /** `tag` (annotated) or `commit` (lightweight); anything else is neither. */
  type: string;
  /** The commit it names (peeled). */
  commit: string;
  /** The tag message (annotated only). */
  message: string;
  /** The tagger date (annotated only). */
  date: string;
  /** True once GitHub said the commit is on main (kept: main only grows); undefined when not (or unknown). */
  onMain?: boolean;
  /** Gone from GitHub since an earlier scan: kept, as the clone kept a deleted tag (journey j 7). */
  gone?: boolean;
  /**
   * The tag's GitHub Release as this scan saw it: `published` (not a draft, not a pre-release), or
   * `prerelease` (published but marked pre-release: withdrawn). Undefined: no Release a caller without a
   * token can see (none, or a draft), or a scan from before FUSHI read Releases.
   */
  release?: "published" | "prerelease";
}

export interface Scan {
  /** `owner/name`: a scan of another repo is never used. */
  repo: string;
  /** When the scan succeeded. */
  at: string;
  tags: ScanTag[];
}

/** A kept download: GitHub's tarball of the commit, with the sha256 it had when it arrived. */
export interface Download {
  repo: string;
  tag: string;
  commit: string;
  /** Checked before an install from the cache uses the tarball. */
  sha256: string;
  message: string;
  date: string;
  downloadedAt: string;
  bytes: number;
}

function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function ensureReleasesDir(home: string): string {
  const dir = releasesDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The last successful scan of `repo`, or undefined. */
export function readScan(home: string, repo: string): Scan | undefined {
  try {
    const s = JSON.parse(readFileSync(join(releasesDir(home), "scan.json"), "utf8")) as Scan;
    return s.repo === repo && Array.isArray(s.tags) && typeof s.at === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

export function writeScan(home: string, s: Scan): void {
  writeJson(join(ensureReleasesDir(home), "scan.json"), s);
}

export const tarballFile = (home: string, commit: string): string =>
  join(releasesDir(home), `${commit}.tar.gz`);
const infoFile = (home: string, commit: string) => join(releasesDir(home), `${commit}.json`);

/** The kept download of `commit` from `repo`, when both its files are there. */
export function readDownload(home: string, repo: string, commit: string): Download | undefined {
  if (!/^[0-9a-f]{40}$/.test(commit) || !existsSync(tarballFile(home, commit))) return undefined;
  try {
    const d = JSON.parse(readFileSync(infoFile(home, commit), "utf8")) as Download;
    return d.commit === commit && d.repo === repo && /^[0-9a-f]{64}$/.test(d.sha256) ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Every kept download of `repo`, newest release first. */
export function listDownloads(home: string, repo: string): Download[] {
  let names: string[] = [];
  try {
    names = readdirSync(releasesDir(home));
  } catch {
    return [];
  }
  return names
    .map((n) => n.match(/^([0-9a-f]{40})\.json$/)?.[1])
    .filter((c): c is string => c !== undefined)
    .map((c) => readDownload(home, repo, c))
    .filter((d): d is Download => d !== undefined)
    .sort((a, b) => byTag(b.tag, a.tag));
}

/** A download kept: the tarball renamed into the cache, then its record. */
export function keepDownload(home: string, d: Download, tarball: string): void {
  ensureReleasesDir(home);
  renameSync(tarball, tarballFile(home, d.commit));
  writeJson(infoFile(home, d.commit), d);
}

export function dropDownload(home: string, commit: string): void {
  rmSync(infoFile(home, commit), { force: true });
  rmSync(tarballFile(home, commit), { force: true });
}

function byTag(a: string, b: string): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  return x && y ? compareSemver(x, y) : a.localeCompare(b);
}

/**
 * The cache's bound: the live version's download (`current`'s release file), the previous one's (the last
 * switch's `from`), the newest release's, and `also` (the one just downloaded); every other one goes.
 */
export function pruneDownloads(home: string, repo: string, also?: string): string[] {
  const keep = new Set<string>();
  if (also) keep.add(also);
  const live = readRelease(linkTarget(join(home, "app"), "current") ?? "")?.commit;
  if (live) keep.add(live);
  const prev = listStates(home)[0]?.from.commit;
  if (prev) for (const d of listDownloads(home, repo)) if (d.commit.startsWith(prev)) keep.add(d.commit);
  const all = listDownloads(home, repo);
  if (all[0]) keep.add(all[0].commit);
  const removed: string[] = [];
  for (const n of safeList(releasesDir(home))) {
    const c = n.match(/^([0-9a-f]{40})\.(?:json|tar\.gz)$/)?.[1];
    if (c && !keep.has(c)) {
      rmSync(join(releasesDir(home), n), { force: true });
      if (!removed.includes(c)) removed.push(c);
    }
  }
  return removed;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
