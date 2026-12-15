// A fresh, migrated registry for a test world, fast: running every migration takes ~50 ms, so each test
// process migrates one template once and each caller gets its own copy of it. openRegistry still opens the
// copy (WAL, foreign keys and the rest per connection) and finds it at the current schema, so it migrates
// nothing. The tests of the migrations themselves (schema-compat, registry) keep running them.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Db, openRegistry, setStopped } from "../../src/core/registry/index.ts";

let template: string | undefined;

/** openRegistry(file) for a new file, copied from a registry migrated once per process; a file that already
 * exists is opened as it is. */
export function migratedRegistry(file: string): Db {
  if (existsSync(file)) return openRegistry(file);
  if (!template) {
    const t = join(mkdtempSync(join(tmpdir(), "fushi-registry-template-")), "registry", "fushi.sqlite");
    const db = openRegistry(t);
    // Everything in the main file, and no -wal or -shm left once it's closed.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    template = t;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  copyFileSync(template, file);
  return openRegistry(file);
}

/** A migrated registry in a new temp folder. With `running`, the kill switch is set to running at that
 * time, as a started daemon leaves it. */
export function tempRegistry(prefix = "fushi-test-", o: { running?: Date } = {}): Db {
  const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), prefix)), "registry", "fushi.sqlite"));
  if (o.running) setStopped(db, false, "console", o.running);
  return db;
}

/** One audit row, as the table stores it. */
export interface AuditRow {
  audit_id: number;
  at: string;
  actor: string;
  kind: string;
  decision: string;
  reason: string | null;
  refs: string;
}

type AuditColumn = keyof AuditRow;
const AUDIT_COLUMNS: readonly AuditColumn[] = [
  "audit_id",
  "at",
  "actor",
  "kind",
  "decision",
  "reason",
  "refs",
];

/** The audit rows of one kind, oldest first: only the columns named, or all of them. Plain objects, so
 * they compare with deepStrictEqual against literals. */
export function audits<C extends AuditColumn = AuditColumn>(
  db: Db,
  kind: string,
  ...columns: C[]
): Array<Pick<AuditRow, C>> {
  const cols = columns.length > 0 ? columns : AUDIT_COLUMNS;
  for (const c of cols) if (!AUDIT_COLUMNS.includes(c)) throw new Error(`not an audit column: ${c}`);
  const rows = db.prepare(`SELECT ${cols.join(", ")} FROM audit WHERE kind = ? ORDER BY audit_id`).all(kind);
  return rows.map((r) => ({ ...r }) as Pick<AuditRow, C>);
}

/** How many audit rows of one kind there are. */
export function auditCount(db: Db, kind: string): number {
  return Number(db.prepare("SELECT count(*) AS n FROM audit WHERE kind = ?").get(kind)?.n);
}
