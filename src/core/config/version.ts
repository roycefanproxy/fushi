// File schema versions (genericity plan §4.4, §5.1): `pack.yaml`, the persona's `config.yaml` and its
// `acl.yaml` each say which shape they are in, `schemaVersion`. Absent reads as 1, today's shape (a pack
// without it gets a one-time owner notice; `fushi config migrate` writes it into config and ACL). A fushid
// reads its own version of each file and the one before it; a newer one is refused before the file's own
// schema runs, naming the version the file needs, so a file written for a later release never fails on
// one of that release's new keys first.

/** A file refused for its `schemaVersion`: the message is the whole refusal, file name first. */
export class SchemaVersionError extends Error {
  override name = "SchemaVersionError";
}

export interface VersionedFile {
  /** The file as the owner knows it (`config.yaml`). */
  name: string;
  /** The newest version this code reads (and writes). */
  current: number;
  /** The oldest it still reads: `current - 1`, never below 1. */
  oldest: number;
  /** What to do about a file newer than `current`, after the refusal's first sentence. */
  newer: string;
  /** What to do about one older than `oldest`. */
  older: string;
}

const MIGRATE_BACKUP =
  "upgrade FUSHI to a release that reads it, or, going back to this release, put back the backup `fushi config migrate` left beside the file";

export const CONFIG_FILE: VersionedFile = {
  name: "config.yaml",
  current: 1,
  oldest: 1,
  newer: MIGRATE_BACKUP,
  older: "run `fushi config migrate`",
};

export const ACL_FILE: VersionedFile = {
  name: "acl.yaml",
  current: 1,
  oldest: 1,
  newer: MIGRATE_BACKUP,
  older: "run `fushi config migrate`",
};

export const PACK_FILE: VersionedFile = {
  name: "pack.yaml",
  current: 1,
  oldest: 1,
  newer: "upgrade FUSHI to load this pack",
  older: "the pack needs updating for this FUSHI",
};

/** "schemaVersion 1", "schemaVersion 1 and 2". */
function reads(f: VersionedFile): string {
  return f.oldest === f.current
    ? `schemaVersion ${f.current} only`
    : `schemaVersion ${f.oldest} to ${f.current}`;
}

/** The raw file's `schemaVersion`: undefined when absent (read as 1), else what it holds, unchecked. */
export function rawSchemaVersion(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return (raw as Record<string, unknown>).schemaVersion;
}

/** The version a raw file is read as, or why it isn't read at all; `label` names the file (its path). */
export function readVersion(
  raw: unknown,
  f: VersionedFile,
  label: string = f.name,
): { ok: true; version: number; declared: boolean } | { ok: false; problem: string } {
  const v = rawSchemaVersion(raw);
  if (v === undefined) return { ok: true, version: 1, declared: false };
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
    return {
      ok: false,
      problem: `${label}: schemaVersion must be a whole number (this FUSHI reads ${reads(f)}), not ${JSON.stringify(v)}`,
    };
  if (v > f.current)
    return {
      ok: false,
      problem: `${label} has schemaVersion ${v}, newer than this FUSHI reads (${reads(f)}): it needs a FUSHI that reads schemaVersion ${v}; ${f.newer}`,
    };
  if (v < f.oldest)
    return {
      ok: false,
      problem: `${label} has schemaVersion ${v}, older than this FUSHI reads (${reads(f)}): ${f.older}`,
    };
  return { ok: true, version: v, declared: true };
}

/** Why a raw file isn't read (its version), or undefined when its version is one this code reads. */
export function versionProblem(raw: unknown, f: VersionedFile, label?: string): string | undefined {
  const r = readVersion(raw, f, label);
  return r.ok ? undefined : r.problem;
}
