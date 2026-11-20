// Repo clone rows (registry migration 17, walkthrough docs/m0/walkthroughs/repo-clones.md §2.7): one per
// registered repo with a `remote`, FUSHI's own clone under `~/.fushi/repos/<id>`. Only Clones
// (src/core/workspace/clones.ts) writes them; RepoSource reads them to pick each repo's read path.
import type { CloneState } from "../config/schema.ts";
import type { Db } from "./db.ts";

export interface CloneRow {
  repoId: string;
  remote: string;
  path: string;
  state: CloneState;
  waitReason: string | undefined;
  sizeBytes: number | undefined;
  estimateBytes: number | undefined;
  createdAt: string;
  lastFetchAt: string | undefined;
  lastFetchOkAt: string | undefined;
  lastFetchError: string | undefined;
  failCount: number;
  reportedAt: string | undefined;
  lastGcAt: string | undefined;
  formerGitDir: string | undefined;
}

interface Row {
  repo_id: string;
  remote: string;
  path: string;
  state: CloneState;
  wait_reason: string | null;
  size_bytes: number | null;
  estimate_bytes: number | null;
  created_at: string;
  last_fetch_at: string | null;
  last_fetch_ok_at: string | null;
  last_fetch_error: string | null;
  fail_count: number;
  reported_at: string | null;
  last_gc_at: string | null;
  former_git_dir: string | null;
}

const u = <T>(v: T | null): T | undefined => v ?? undefined;

const fromRow = (r: Row): CloneRow => ({
  repoId: r.repo_id,
  remote: r.remote,
  path: r.path,
  state: r.state,
  waitReason: u(r.wait_reason),
  sizeBytes: u(r.size_bytes),
  estimateBytes: u(r.estimate_bytes),
  createdAt: r.created_at,
  lastFetchAt: u(r.last_fetch_at),
  lastFetchOkAt: u(r.last_fetch_ok_at),
  lastFetchError: u(r.last_fetch_error),
  failCount: r.fail_count,
  reportedAt: u(r.reported_at),
  lastGcAt: u(r.last_gc_at),
  formerGitDir: u(r.former_git_dir),
});

export function getClone(db: Db, repoId: string): CloneRow | undefined {
  const r = db.prepare("SELECT * FROM repo_clones WHERE repo_id = ?").get(repoId) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

export function listClones(db: Db): CloneRow[] {
  return (db.prepare("SELECT * FROM repo_clones ORDER BY repo_id").all() as unknown as Row[]).map(fromRow);
}

export function insertClone(
  db: Db,
  c: { repoId: string; remote: string; path: string; at: Date; estimateBytes?: number },
): CloneRow {
  db.prepare(
    `INSERT INTO repo_clones (repo_id, remote, path, state, estimate_bytes, created_at)
       VALUES (?, ?, ?, 'waiting', ?, ?)`,
  ).run(c.repoId, c.remote, c.path, c.estimateBytes ?? null, c.at.toISOString());
  return getClone(db, c.repoId) as CloneRow;
}

export interface ClonePatch {
  remote?: string;
  state?: CloneState;
  waitReason?: string | null;
  sizeBytes?: number | null;
  estimateBytes?: number | null;
  lastFetchAt?: string;
  lastFetchOkAt?: string;
  lastFetchError?: string | null;
  failCount?: number;
  reportedAt?: string | null;
  lastGcAt?: string;
  formerGitDir?: string | null;
}

const COLUMNS: Record<keyof ClonePatch, string> = {
  remote: "remote",
  state: "state",
  waitReason: "wait_reason",
  sizeBytes: "size_bytes",
  estimateBytes: "estimate_bytes",
  lastFetchAt: "last_fetch_at",
  lastFetchOkAt: "last_fetch_ok_at",
  lastFetchError: "last_fetch_error",
  failCount: "fail_count",
  reportedAt: "reported_at",
  lastGcAt: "last_gc_at",
  formerGitDir: "former_git_dir",
};

export function updateClone(db: Db, repoId: string, patch: ClonePatch): CloneRow {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof ClonePatch, string | number | null]>) {
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    values.push(value);
  }
  if (sets.length > 0)
    db.prepare(`UPDATE repo_clones SET ${sets.join(", ")} WHERE repo_id = ?`).run(...values, repoId);
  const row = getClone(db, repoId);
  if (!row) throw new Error(`no clone row ${repoId}`);
  return row;
}

export function deleteClone(db: Db, repoId: string): void {
  db.prepare("DELETE FROM repo_clones WHERE repo_id = ?").run(repoId);
}
