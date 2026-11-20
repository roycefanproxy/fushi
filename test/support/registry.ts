// A fresh, migrated registry for a test world, fast: running every migration takes ~50 ms, so each test
// process migrates one template once and each caller gets its own copy of it. openRegistry still opens the
// copy (WAL, foreign keys and the rest per connection) and finds it at the current schema, so it migrates
// nothing. The tests of the migrations themselves (schema-compat, registry) keep running them.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Db, openRegistry } from "../../src/core/registry/index.ts";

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
