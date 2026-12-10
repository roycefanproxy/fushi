// Skills and packs (registry migration 11): the owner's update offers for skills sources, each source's
// last check, and the fingerprints of the programs tool manifests run.
import type { Db } from "./db.ts";

export type OfferState = "pending" | "pinned" | "declined" | "superseded" | "failed";

/** What an offer's card said: kept so `/fushi skills` and a restart can show it again. */
export interface OfferSummary {
  skills: string[];
  added: string[];
  removed: string[];
  scripts: string[];
  tools: string[];
  flags: string[];
  stat: string;
  /** What of the source's watched paths it touches (`skills/alpha (alpha)`); absent on older offers. */
  touches?: string[];
  /** Offered because the owner asked (`/fushi skills check`), though it touches none of them. */
  forced?: boolean;
}

export interface SkillOffer {
  offerId: string;
  sourceId: string;
  fromCommit: string | undefined;
  toCommit: string;
  state: OfferState;
  summary: OfferSummary;
  reason: string | undefined;
  chatId: string | undefined;
  messageId: string | undefined;
  createdAt: string;
  decidedAt: string | undefined;
  decidedBy: string | undefined;
}

interface OfferRow {
  offer_id: string;
  source_id: string;
  from_commit: string | null;
  to_commit: string;
  state: OfferState;
  summary: string;
  reason: string | null;
  chat_id: string | null;
  message_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const offerOf = (r: OfferRow): SkillOffer => ({
  offerId: r.offer_id,
  sourceId: r.source_id,
  fromCommit: r.from_commit ?? undefined,
  toCommit: r.to_commit,
  state: r.state,
  summary: JSON.parse(r.summary) as OfferSummary,
  reason: r.reason ?? undefined,
  chatId: r.chat_id ?? undefined,
  messageId: r.message_id ?? undefined,
  createdAt: r.created_at,
  decidedAt: r.decided_at ?? undefined,
  decidedBy: r.decided_by ?? undefined,
});

export function insertOffer(
  db: Db,
  o: {
    offerId: string;
    sourceId: string;
    fromCommit?: string;
    toCommit: string;
    summary: OfferSummary;
    at: Date;
  },
): SkillOffer {
  db.prepare(
    `INSERT INTO skill_offers (offer_id, source_id, from_commit, to_commit, state, summary, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    o.offerId,
    o.sourceId,
    o.fromCommit ?? null,
    o.toCommit,
    JSON.stringify(o.summary),
    o.at.toISOString(),
  );
  return getOffer(db, o.offerId) as SkillOffer;
}

export function getOffer(db: Db, offerId: string): SkillOffer | undefined {
  const r = db.prepare("SELECT * FROM skill_offers WHERE offer_id = ?").get(offerId) as OfferRow | undefined;
  return r ? offerOf(r) : undefined;
}

/** The offer of this head, unless it was superseded. */
export function offerFor(db: Db, sourceId: string, toCommit: string): SkillOffer | undefined {
  const r = db
    .prepare("SELECT * FROM skill_offers WHERE source_id = ? AND to_commit = ? AND state <> 'superseded'")
    .get(sourceId, toCommit) as OfferRow | undefined;
  return r ? offerOf(r) : undefined;
}

export function offers(db: Db, o: { state?: OfferState; sourceId?: string } = {}): SkillOffer[] {
  const rows = db
    .prepare(
      `SELECT * FROM skill_offers WHERE (? IS NULL OR state = ?) AND (? IS NULL OR source_id = ?)
       ORDER BY created_at DESC, offer_id`,
    )
    .all(o.state ?? null, o.state ?? null, o.sourceId ?? null, o.sourceId ?? null) as unknown as OfferRow[];
  return rows.map(offerOf);
}

export function setOfferCard(db: Db, offerId: string, chatId: string, messageId: string): void {
  db.prepare("UPDATE skill_offers SET chat_id = ?, message_id = ? WHERE offer_id = ?").run(
    chatId,
    messageId,
    offerId,
  );
}

/** Decides a pending offer; false when it was decided already. */
export function decideOffer(
  db: Db,
  offerId: string,
  state: Exclude<OfferState, "pending">,
  by: string,
  at: Date,
  reason?: string,
): boolean {
  const r = db
    .prepare(
      "UPDATE skill_offers SET state = ?, decided_by = ?, decided_at = ?, reason = ? WHERE offer_id = ? AND state = 'pending'",
    )
    .run(state, by, at.toISOString(), reason ?? null, offerId);
  return Number(r.changes) === 1;
}

/** A head a check skipped quietly: its changes touch none of the source's watched paths (migration 31). */
export interface SkippedHead {
  from: string;
  to: string;
  /** Commits from `from` to `to`; undefined when git couldn't count them. */
  commits?: number;
  /** Files the change touches. */
  files: number;
  at: string;
}

export interface SkillCheck {
  sourceId: string;
  checkedAt: string;
  head: string | undefined;
  error: string | undefined;
  /** The head the last check skipped quietly, if it did. */
  skipped: SkippedHead | undefined;
}

export function lastCheck(db: Db, sourceId: string): SkillCheck | undefined {
  const r = db.prepare("SELECT * FROM skill_checks WHERE source_id = ?").get(sourceId) as
    | {
        source_id: string;
        checked_at: string;
        head: string | null;
        error: string | null;
        skipped: string | null;
      }
    | undefined;
  return r
    ? {
        sourceId: r.source_id,
        checkedAt: r.checked_at,
        head: r.head ?? undefined,
        error: r.error ?? undefined,
        skipped: r.skipped ? (JSON.parse(r.skipped) as SkippedHead) : undefined,
      }
    : undefined;
}

/** Records the head the source's last check skipped quietly, or (undefined) that it skipped none. */
export function recordSkipped(db: Db, sourceId: string, skipped: SkippedHead | undefined): void {
  db.prepare("UPDATE skill_checks SET skipped = ? WHERE source_id = ?").run(
    skipped ? JSON.stringify(skipped) : null,
    sourceId,
  );
}

export function recordCheck(db: Db, sourceId: string, at: Date, head?: string, error?: string): void {
  db.prepare(
    `INSERT INTO skill_checks (source_id, checked_at, head, error) VALUES (?, ?, ?, ?)
     ON CONFLICT (source_id) DO UPDATE SET checked_at = excluded.checked_at,
       head = coalesce(excluded.head, skill_checks.head), error = excluded.error`,
  ).run(sourceId, at.toISOString(), head ?? null, error?.slice(0, 500) ?? null);
}

export interface ToolFingerprint {
  program: string;
  path: string;
  sha256: string;
  /** When this path, hash and version were first recorded. */
  recordedAt: string;
  notifiedSha: string | undefined;
  /** What the program's version probe printed (its version number when it has one); none read yet. */
  version: string | undefined;
  /** The last change of hash or version (CLI version drift): when, and what was recorded before it. */
  changedAt: string | undefined;
  previous: { sha256: string; version?: string; path: string } | undefined;
}

export function fingerprint(db: Db, program: string): ToolFingerprint | undefined {
  const r = db.prepare("SELECT * FROM tool_fingerprints WHERE program = ?").get(program) as
    | {
        program: string;
        path: string;
        sha256: string;
        recorded_at: string;
        notified_sha: string | null;
        version: string | null;
        changed_at: string | null;
        previous: string | null;
      }
    | undefined;
  if (!r) return undefined;
  let previous: ToolFingerprint["previous"];
  try {
    const p = r.previous === null ? undefined : (JSON.parse(r.previous) as Record<string, unknown>);
    if (p && typeof p.sha256 === "string" && typeof p.path === "string")
      previous = {
        sha256: p.sha256,
        path: p.path,
        ...(typeof p.version === "string" ? { version: p.version } : {}),
      };
  } catch {}
  return {
    program: r.program,
    path: r.path,
    sha256: r.sha256,
    recordedAt: r.recorded_at,
    notifiedSha: r.notified_sha ?? undefined,
    version: r.version ?? undefined,
    changedAt: r.changed_at ?? undefined,
    previous,
  };
}

/**
 * Writes a program's record. `version` absent keeps the recorded one (a probe that failed); `change` sets
 * the last change; `notifiedSha` absent keeps the recorded one.
 */
export function recordFingerprint(
  db: Db,
  f: {
    program: string;
    path: string;
    sha256: string;
    at: Date;
    notifiedSha?: string;
    version?: string;
    change?: { at: Date; previous: { sha256: string; version?: string; path: string } };
  },
): void {
  db.prepare(
    `INSERT INTO tool_fingerprints (program, path, sha256, recorded_at, notified_sha, version, changed_at, previous)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (program) DO UPDATE SET path = excluded.path, sha256 = excluded.sha256,
       recorded_at = excluded.recorded_at, notified_sha = coalesce(excluded.notified_sha, tool_fingerprints.notified_sha),
       version = coalesce(excluded.version, tool_fingerprints.version),
       changed_at = coalesce(excluded.changed_at, tool_fingerprints.changed_at),
       previous = coalesce(excluded.previous, tool_fingerprints.previous)`,
  ).run(
    f.program,
    f.path,
    f.sha256,
    f.at.toISOString(),
    f.notifiedSha ?? null,
    f.version ?? null,
    f.change ? f.change.at.toISOString() : null,
    f.change ? JSON.stringify(f.change.previous) : null,
  );
}

/** A manifest tool's last known health (migration 33; src/core/packs/health.ts). */
export interface ToolHealthRow {
  tool: string;
  pack?: string;
  packHash?: string;
  fushiVersion?: string;
  state: "working" | "setup" | "failing" | "unknown";
  /** FUSHI's own account of a setup problem or failure (src/core/packs/health.ts `HealthReason`). */
  reason?: unknown;
  source?: "call" | "check" | "diagnosis";
  since: string;
  checkedAt?: string;
  lastOkAt?: string;
  lastOkVersion?: string;
  /** Blocks seen on runs that worked (keys), so never a cause. */
  benign: string[];
}

export function toolHealthRow(db: Db, tool: string): ToolHealthRow | undefined {
  const r = db.prepare("SELECT * FROM tool_health WHERE tool = ?").get(tool) as
    | {
        tool: string;
        pack: string | null;
        pack_hash: string | null;
        fushi_version: string | null;
        state: ToolHealthRow["state"];
        reason: string | null;
        source: "call" | "check" | "diagnosis" | null;
        since: string;
        checked_at: string | null;
        last_ok_at: string | null;
        last_ok_version: string | null;
        benign: string;
      }
    | undefined;
  if (!r) return undefined;
  let reason: unknown;
  let benign: string[] = [];
  try {
    reason = r.reason === null ? undefined : JSON.parse(r.reason);
  } catch {}
  try {
    const b = JSON.parse(r.benign) as unknown;
    if (Array.isArray(b)) benign = b.filter((x): x is string => typeof x === "string");
  } catch {}
  return {
    tool: r.tool,
    ...(r.pack !== null ? { pack: r.pack } : {}),
    ...(r.pack_hash !== null ? { packHash: r.pack_hash } : {}),
    ...(r.fushi_version !== null ? { fushiVersion: r.fushi_version } : {}),
    state: r.state,
    ...(reason !== undefined ? { reason } : {}),
    ...(r.source !== null ? { source: r.source } : {}),
    since: r.since,
    ...(r.checked_at !== null ? { checkedAt: r.checked_at } : {}),
    ...(r.last_ok_at !== null ? { lastOkAt: r.last_ok_at } : {}),
    ...(r.last_ok_version !== null ? { lastOkVersion: r.last_ok_version } : {}),
    benign,
  };
}

export function putToolHealth(db: Db, h: ToolHealthRow): void {
  db.prepare(
    `INSERT INTO tool_health (tool, pack, pack_hash, fushi_version, state, reason, source, since, checked_at,
       last_ok_at, last_ok_version, benign)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tool) DO UPDATE SET pack = excluded.pack, pack_hash = excluded.pack_hash,
       fushi_version = excluded.fushi_version, state = excluded.state, reason = excluded.reason,
       source = excluded.source, since = excluded.since, checked_at = excluded.checked_at,
       last_ok_at = excluded.last_ok_at, last_ok_version = excluded.last_ok_version, benign = excluded.benign`,
  ).run(
    h.tool,
    h.pack ?? null,
    h.packHash ?? null,
    h.fushiVersion ?? null,
    h.state,
    h.reason === undefined ? null : JSON.stringify(h.reason),
    h.source ?? null,
    h.since,
    h.checkedAt ?? null,
    h.lastOkAt ?? null,
    h.lastOkVersion ?? null,
    JSON.stringify(h.benign.slice(-32)),
  );
}
