// Audit log writer (T3): one append-only row per decision. Refs are JSON and never hold secret values:
// any string equal to or containing a known secret value is redacted before it is written.
import type { StatementSync } from "node:sqlite";
import type { Db } from "../registry/db.ts";

export interface AuditEntry {
  /** Who acted or asked: an internal ID, `console`, `fushid`, or a session ID. */
  actor: string;
  /** What was decided, e.g. `acl.decision`, `daemon.start`. */
  kind: string;
  /** The outcome, e.g. `allow`, `drop`, `limited`. */
  decision: string;
  reason?: string;
  /** IDs and facts that tie the row to other records; internal IDs only. */
  refs?: Record<string, unknown>;
  at?: Date;
}

export interface AuditOptions {
  now?: () => Date;
  /** The secret values currently loaded, read at every write. */
  secretValues?: () => Iterable<string>;
}

export const REDACTED = "[redacted]";

export class AuditLog {
  readonly #insert: StatementSync;
  readonly #now: () => Date;
  readonly #secretValues: () => Iterable<string>;

  constructor(db: Db, options: AuditOptions = {}) {
    this.#insert = db.prepare(
      "INSERT INTO audit (at, actor, kind, decision, reason, refs) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.#now = options.now ?? (() => new Date());
    this.#secretValues = options.secretValues ?? (() => []);
  }

  /** Writes one row and returns its ID. Throws if the row can't be written; callers then fail closed. */
  write(entry: AuditEntry): number {
    const secrets = [...this.#secretValues()].filter((v) => v !== "");
    const clean = (s: string) => (secrets.some((v) => s.includes(v)) ? REDACTED : s);
    const refs = JSON.stringify(redact(entry.refs ?? {}, clean));
    const { lastInsertRowid } = this.#insert.run(
      (entry.at ?? this.#now()).toISOString(),
      clean(entry.actor),
      entry.kind,
      clean(entry.decision),
      entry.reason === undefined ? null : clean(entry.reason),
      refs,
    );
    return Number(lastInsertRowid);
  }
}

function redact(value: unknown, clean: (s: string) => string): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, clean));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [clean(k), redact(v, clean)]),
    );
  }
  return value;
}
