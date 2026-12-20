// Taint completeness (safeguards §4, step 3): the session manager's half of the outside-content mark.
//   - `markLive` puts sources on a live session's mark and keeps it in the session's row, once, before the
//     model reads what set it, and tells the session manager when the session was first marked (what taint
//     changes, step 4). Every place that marks a running turn's session goes through it; the turn's own
//     messages are marked as they are taken (./manager-intake.ts `takeIn`), and the manager checks after.
//   - `toolMark` judges a tool call by what it reads (./../risk/outside.ts for the tool, ../risk/trust.ts for
//     a Bash call's commands and a file tool's paths). The guard calls it as a call is allowed (before it
//     runs: what the input decides marks then), and again after it ran (fail closed, before any other
//     after-tool work). It also records the session's first private read (`markPrivate`, safeguards §5).
//   - The inheritance reads are ../registry/carried.ts: what a marked session wrote carries its mark (topic
//     entries, people notes, memory facts and repo memory, briefs, jobs, FUSHI's own chat lines, an
//     episode's earlier sessions), and a session that reads it, or starts from it, takes the mark.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AuditLog } from "../audit/index.ts";
import type { EventHub } from "../protocol/hub.ts";
import { type Db, getSession, trustedInEpisode, updateSession } from "../registry/index.ts";
import {
  type ContentSource,
  FILE_READ_TOOLS,
  markOutside,
  type OutsideRules,
  type OwnerUpload,
  privateSource,
  trustedByConfig,
} from "../risk/outside.ts";
import { bashTrust, type FileStamp, gitBlobOid, pathTrust, type TrustedPlaces } from "../risk/trust.ts";
import { summaryOf } from "./manager-helpers.ts";
import type { Live } from "./manager-types.ts";

/** What marking reads of the manager. */
export interface MarkOptions {
  db: Db;
  hub: EventHub;
  /** For the `taint.override` row of a read the owner's `clean` override kept clean (`sessions.taint`). */
  audit?: Pick<AuditLog, "write">;
}

/**
 * Puts `sources` on the session's mark (it never goes down) and keeps it in the session's row; the console
 * hears when the session became marked. True when the mark changed.
 */
export function markLive(
  o: MarkOptions,
  live: Live,
  sources: readonly ContentSource[] | ContentSource,
  rules?: OutsideRules,
): boolean {
  const before = live.integrity;
  for (const s of Array.isArray(sources) ? sources : [sources])
    live.integrity = markOutside(live.integrity, s as ContentSource, rules);
  if (live.integrity === before) return false;
  o.hub.transaction((emit) => {
    const after = updateSession(o.db, live.sessionId, {
      outsideContent: live.integrity.outside,
      outsideSources: live.integrity.sources,
      ...(live.integrity.kinds ? { outsideKinds: live.integrity.kinds } : {}),
    });
    if (before.outside !== live.integrity.outside) emit("session.updated", { session: summaryOf(after) });
  });
  // Safeguards §4 step 4: the session manager narrows the session at its mark (`Live.marked`).
  if (!before.outside && live.integrity.outside) live.marked?.();
  return true;
}

/**
 * Safeguards §5: records the session's first private read (src/core/risk/outside.ts `privateSource`) on it
 * and its row, once; it never goes back. True when this was the first.
 */
export function markPrivate(o: Pick<MarkOptions, "db">, live: Live, source: string): boolean {
  if (live.privateRead !== undefined) return false;
  live.privateRead = source;
  updateSession(o.db, live.sessionId, { privateRead: source });
  return true;
}

/** `markLive` with carried sources (text a marked session wrote, named by why). */
export function markCarried(o: MarkOptions, live: Live, why: readonly (string | undefined)[]): boolean {
  const sources = why
    .filter((w): w is string => w !== undefined)
    .map((source) => ({ kind: "carried" as const, source }));
  return sources.length > 0 && markLive(o, live, sources);
}

/**
 * An image or file the owner sent, read again through fushid's own paths (a quote of it, `chat_history`,
 * `view_image`; owner decision 2026-12-12, Trust this). A lookup only, never a new upload: `trusted` when the
 * owner trusted that message in this conversation (it reads clean); the session's own upload when it is one
 * not trusted yet (it marks as that same upload, so its card still covers it); undefined otherwise (it marks
 * as before, as something else: a forward's images read as the owner's too). Owner sessions only, never a
 * job run's.
 */
export function uploadReread(
  o: Pick<MarkOptions, "db">,
  live: Live,
  messageId: string | undefined,
): { trusted: true } | { upload: OwnerUpload } | undefined {
  if (messageId === undefined || live.profile !== "owner" || live.job) return undefined;
  const episodeId = getSession(o.db, live.sessionId)?.episodeId;
  if (episodeId !== undefined && trustedInEpisode(o.db, episodeId).has(messageId)) return { trusted: true };
  const upload = live.integrity.kinds?.uploads.find((u) => u.messageId === messageId);
  return upload ? { upload } : undefined;
}

/** The mark a session's writes carry now: its first source when marked, "" when clean. */
export function markOf(live: Pick<Live, "integrity">): string {
  return live.integrity.outside ? (live.integrity.sources[0] ?? "outside content") : "";
}

/** Tools whose writes the session's later reads may trust, and the input field naming the file. */
const WRITE_TARGET: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
/** Fields naming what a file tool reads. */
const READ_TARGET: Readonly<Record<string, { field: string; kind: "file" | "tree" }>> = {
  Read: { field: "file_path", kind: "file" },
  Edit: { field: "file_path", kind: "file" },
  MultiEdit: { field: "file_path", kind: "file" },
  NotebookEdit: { field: "notebook_path", kind: "file" },
  Grep: { field: "path", kind: "tree" },
};

/** What a tool call reads, as a content source: with `trusted` or `why` for a Bash call or a file tool. */
export async function toolSourceOf(
  tool: string,
  input: unknown,
  places: () => TrustedPlaces,
): Promise<ContentSource> {
  if (tool === "Bash") {
    const t = await bashTrust(input, places());
    return t.trusted
      ? { kind: "tool", tool, input, trusted: true }
      : { kind: "tool", tool, input, why: t.why };
  }
  if (FILE_READ_TOOLS.has(tool)) {
    const spec = READ_TARGET[tool];
    const rec = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const p = spec ? rec[spec.field] : undefined;
    const target = typeof p === "string" && p !== "" ? p : spec?.kind === "tree" ? "." : undefined;
    if (target === undefined || !spec) return { kind: "tool", tool, input, why: `a ${tool} with no path` };
    const t = await pathTrust(target, spec.kind, places());
    if (!t.trusted) return { kind: "tool", tool, input, why: t.why };
    return { kind: "tool", tool, input, trusted: true };
  }
  return { kind: "tool", tool, input };
}

/**
 * Marks the session for a tool call by what it reads (safeguards §4). `before`: the call was just allowed
 * and hasn't run; `after`: it ran, and a clean session's own file write is remembered as one its later
 * reads may trust.
 */
export async function toolMark(
  o: MarkOptions,
  live: Live,
  call: { tool: string; input: unknown; phase: "before" | "after"; failed?: boolean },
  rules: OutsideRules,
  places: () => TrustedPlaces,
): Promise<void> {
  const source = await toolSourceOf(call.tool, call.input, places);
  // Safeguards §5: before it runs too, so a question written while it does is carded (fail closed). The
  // result is read after it ran: its override's audit row then.
  markRead(o, live, source, rules, call.phase === "after");
  if (call.phase === "after" && !call.failed && !live.integrity.outside)
    await rememberWrite(live, call.tool, call.input, places);
}

/**
 * Marks the session for reading `source` (safeguards §4, `markLive`) and records it as the session's first
 * private read when it is one (§5, `privateSource`): what a tool call's own result does (`toolMark`), and
 * what a manifest tool's output that reaches the session through another tool does (`follow_up`'s check).
 * A clean session's read that the owner's `clean` override kept clean is audited (`read`: the result is
 * read now, not only allowed).
 */
export function markRead(
  o: MarkOptions,
  live: Live,
  source: ContentSource,
  rules: OutsideRules,
  read = true,
): void {
  const wasClean = !live.integrity.outside;
  markLive(o, live, source, rules);
  const priv = privateSource(source, rules);
  if (priv !== undefined) markPrivate(o, live, priv);
  if (read && wasClean) auditTrusted(o, live, source, rules);
}

/**
 * Safeguards §4: a `taint.override` audit row for a read that stayed clean only because of the owner's
 * `clean` override (`sessions.taint`); nothing for any other read.
 */
export function auditTrusted(
  o: Pick<MarkOptions, "audit">,
  live: Pick<Live, "sessionId">,
  source: ContentSource,
  rules: OutsideRules,
): void {
  const t = trustedByConfig(source, rules);
  if (!t) return;
  o.audit?.write({
    actor: live.sessionId,
    kind: "taint.override",
    decision: "clean",
    refs: { pack: t.pack, tool: t.tool, dataClass: t.dataClass, hash: t.hash, sessionId: live.sessionId },
  });
}

/** A clean session's Write or Edit: its file, as it is now (stat + normalized git blob OID, W2), is trusted. */
async function rememberWrite(
  live: Live,
  tool: string,
  input: unknown,
  places: () => TrustedPlaces,
): Promise<void> {
  const field = WRITE_TARGET[tool];
  if (!field) return;
  const p = (input as Record<string, unknown> | undefined)?.[field];
  if (typeof p !== "string" || p === "") return;
  try {
    const pl = places();
    const abs = p.startsWith("/") ? p : join(pl.cwd, p);
    const real = realpathSync(abs);
    const st1 = statSync(real);
    if (!st1.isFile()) return;
    let oid = await gitBlobOid(real, pl);
    let st = statSync(real);
    if (st.size !== st1.size || st.mtimeMs !== st1.mtimeMs) {
      // Re-hash once if a write settled between stat and hash; drop oid if still mutating concurrently.
      oid = await gitBlobOid(real, pl);
      const st2 = statSync(real);
      if (st2.size !== st.size || st2.mtimeMs !== st.mtimeMs) oid = undefined;
      st = st2;
    }
    live.cleanWrites ??= new Map<string, FileStamp>();
    live.cleanWrites.set(real, {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ...(oid !== undefined ? { oid } : {}),
    });
  } catch {
    // Not there: nothing to trust.
  }
}

/** FUSHI's Claude config folder's own transcript folder of a session, by its runtime session ID. */
export function ownTranscriptDir(claudeConfigDir: string, sdkSessionId: string | undefined): string[] {
  if (!sdkSessionId || !/^[\w-]{8,80}$/.test(sdkSessionId)) return [];
  const projects = join(claudeConfigDir, "projects");
  try {
    return readdirSync(projects)
      .map((p) => join(projects, p, sdkSessionId))
      .filter((d) => {
        try {
          return statSync(d).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}
