// Opens the persona's registry (T3): one sqlite file in the runtime home, WAL mode, foreign keys on,
// migrated to the latest schema. The folder is owner-only (0700), the file 0600.
//
// The schema floor (upgrade walkthrough §2.10): from migration 19 on the registry keeps the oldest schema
// a fushid may know and still run on it (`schema_compat`). A registry newer than this code is run on as it
// is when its floor is at most what this code knows (an expand step since, which this code ignores), and
// refused otherwise, with the terminal restore as the way back. Before migrating, the registry is backed up.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codeFloor, MIGRATIONS, type Migration } from "./migrations.ts";

export class RegistryError extends Error {
  override name = "RegistryError";
}

export type Db = DatabaseSync;

export interface OpenOptions {
  /** For tests; defaults to the shipped migrations. */
  migrations?: readonly Migration[];
  /**
   * Before a migration runs on a registry that has data: a copy in `dir` (`<ts>-pre-<label>.sqlite`), the
   * newest `keep` kept (default 10). Used only for terminal restores.
   */
  backup?: { dir: string; label: string; keep?: number };
  /** What opening did beyond the usual: a backup taken, or a newer registry run on as it is. */
  report?: (event: OpenEvent) => void;
}

export type OpenEvent =
  | { kind: "backup"; file: string; from: number; to: number }
  | { kind: "newer"; registry: number; code: number; floor: number };

/** Backups kept by default (walkthrough §3 default 11). */
export const BACKUPS_KEPT = 10;

/** Opens (creating if needed) and migrates the registry at `file`, e.g. `Paths.registryFile`. */
export function openRegistry(file: string, options: OpenOptions = {}): Db {
  const migrations = options.migrations ?? MIGRATIONS;
  ensurePrivateDir(dirname(file));
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    chmodSync(file, 0o600);
    const mode = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode: string } | undefined;
    if (mode?.journal_mode !== "wal") throw new RegistryError(`cannot enable WAL on ${file}`);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
    migrate(db, migrations, file, options);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export function schemaVersion(db: Db): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

/** The registry's schema floor, or undefined for a registry from before floors (or a new file). */
export function schemaFloor(db: Db): number | undefined {
  const t = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_compat'").get();
  if (!t) return undefined;
  const r = db.prepare("SELECT floor FROM schema_compat WHERE id = 1").get() as { floor: number } | undefined;
  return r?.floor;
}

const RESTORE_HINT =
  "To go back further, restore a backup at the terminal: tools/deploy-live.sh --restore <backup> <tag>.";

/** Why this code can't run on a registry at `registry` with `floor`; undefined when it can. */
export function newerRefusal(
  registry: number,
  floor: number | undefined,
  migrations: readonly Migration[] = MIGRATIONS,
): string | undefined {
  const latest = migrations.length;
  if (registry <= latest) return undefined;
  if (codeFloor(migrations) === undefined)
    // Code from before floors refuses any newer registry, as v0.1.0 does.
    return `schema version ${registry}, but this fushid knows only up to ${latest} and reads no schema floor. ${RESTORE_HINT}`;
  if (floor === undefined)
    return `schema version ${registry} with no schema floor, and this fushid knows only up to ${latest}. ${RESTORE_HINT}`;
  if (floor > latest)
    return `schema version ${registry} with schema floor ${floor}: it needs a fushid that knows schema ${floor} or newer, and this one knows ${latest}. ${RESTORE_HINT}`;
  return undefined;
}

function migrate(db: Db, migrations: readonly Migration[], file: string, options: OpenOptions): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1)
      throw new RegistryError(`migration ${i} has version ${m.version}, want ${i + 1}`);
  });
  const latest = migrations.length;
  const current = schemaVersion(db);
  if (current > latest) {
    const floor = schemaFloor(db);
    const refused = newerRefusal(current, floor, migrations);
    if (refused) throw new RegistryError(`${file} has ${refused}`);
    // A newer registry this code can run on (§2.10): nothing is migrated, nothing it doesn't know is read.
    options.report?.({ kind: "newer", registry: current, code: latest, floor: floor as number });
    return;
  }
  if (current > 0 && current < latest && options.backup) {
    const backup = backupRegistry(db, options.backup);
    options.report?.({ kind: "backup", file: backup, from: current, to: latest });
  }
  for (const m of migrations.slice(current)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check inside the write lock, in case another process migrated meanwhile.
      if (schemaVersion(db) >= m.version) {
        db.exec("COMMIT");
        continue;
      }
      db.exec(m.sql);
      if (m.floor !== undefined) {
        const was = schemaFloor(db);
        if (was !== undefined && m.floor < was)
          throw new Error(`it would lower the schema floor from ${was} to ${m.floor}`);
        db.prepare(
          "INSERT INTO schema_compat (id, floor) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET floor = excluded.floor",
        ).run(m.floor);
      }
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new RegistryError(`migration ${m.version} failed: ${(err as Error).message}`);
    }
  }
  const problems = db.prepare("PRAGMA foreign_key_check").all();
  if (problems.length > 0) throw new RegistryError(`${file} has ${problems.length} foreign key problems`);
}

/** A consistent copy of the registry (`VACUUM INTO`), then the oldest copies past `keep` removed. */
export function backupRegistry(
  db: Db,
  b: { dir: string; label: string; keep?: number },
  at: Date = new Date(),
): string {
  ensurePrivateDir(b.dir);
  const ts = at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const label = b.label.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
  let file = join(b.dir, `${ts}-pre-${label}.sqlite`);
  for (let i = 1; existsSync(file); i++) file = join(b.dir, `${ts}-pre-${label}-${i}.sqlite`);
  db.prepare("VACUUM INTO ?").run(file);
  chmodSync(file, 0o600);
  const all = readdirSync(b.dir)
    .filter((f) => f.endsWith(".sqlite"))
    .map((f) => ({ f, t: statSync(join(b.dir, f)).mtimeMs }))
    .sort((x, y) => y.t - x.t || y.f.localeCompare(x.f));
  for (const old of all.slice(b.keep ?? BACKUPS_KEPT)) rmSync(join(b.dir, old.f), { force: true });
  return file;
}

/** `fushid --check --json`'s schema part: the registry as it is, read only, against this code. */
export interface SchemaCheck {
  /** The registry's schema version (0: no registry yet). */
  registry: number;
  /** The schema this code knows. */
  code: number;
  /** The registry's floor once this code ran on it (migrated, or as it is when newer). */
  floor: number | undefined;
  /** The migrations this code would run, in order. */
  new: Array<{ version: number; name: string; kind: "expand" | "contract" | "history" }>;
  canRun: boolean;
  /** Why not, when `canRun` is false. */
  reason?: string;
}

export function inspectRegistry(file: string, migrations: readonly Migration[] = MIGRATIONS): SchemaCheck {
  const code = migrations.length;
  let registry = 0;
  let floor: number | undefined;
  if (existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      registry = schemaVersion(db);
      floor = schemaFloor(db);
    } finally {
      db.close();
    }
  }
  const pending = migrations.slice(registry).map((m) => ({
    version: m.version,
    name: m.name ?? `migration ${m.version}`,
    kind: m.kind ?? ("history" as const),
  }));
  const refused = newerRefusal(registry, floor, migrations);
  const after = registry > code ? floor : Math.max(floor ?? 0, codeFloor(migrations) ?? 0) || undefined;
  return {
    registry,
    code,
    floor: after,
    new: pending,
    canRun: refused === undefined,
    ...(refused ? { reason: refused } : {}),
  };
}

function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mode = statSync(dir).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new RegistryError(`registry folder ${dir} is ${mode.toString(8).padStart(3, "0")}, want 700`);
  }
}
