// Tool health (owner decision 2026-12-10): fushid, not the model, knows whether each manifest tool works in
// its sandbox and, when it doesn't, what likely blocked it. A sandbox block used to reach a session as a
// third-party CLI's error and advice (a CLI whose login key the sandbox kept from it told the session to move
// the key into a plain file, and the session passed that on); now fushid decides from its own signals, tells
// the owner the pack fix once, and gives the session FUSHI's words instead of the CLI's.
//
// Signals, all fushid's own, never the tool's text:
// - free on every call (src/core/manifests/run.ts `RunSignals`): the hosts the call's proxy refused, and
//   whether its program was denied its start (the wrapper's exit 71);
// - a diagnosis (src/core/manifests/denials.ts): a `log stream` started for it alone, the tool re-run (its
//   `check`, or the same call when the tool is re-runnable: `rerunnable`), that run's tagged sandbox lines read
//   (the kernel's, or sandboxd's reports in their place), the stream stopped. A run that failed with no line
//   is re-run once (a line can be lost), never more. A tool with neither is judged on its own watched calls
//   (`watchCall`). No log reader runs otherwise, and a session never reads the system log.
// A diagnosis runs on a tool's first failure in its current health state (at most once per
// `AUTO_EVERY_MS` per tool), at load for a check that fails, and when the owner asks (`pack_request
// diagnose`, owner sessions only, once a minute per tool). Checks run at load (so after an install or an
// upgrade), when a program the tool runs changes, in a diagnosis and when asked; never on a timer.
//
// Words are calibrated: a block seen in one failing run is evidence (a CLI can touch the Keychain in passing
// and fail for another reason), so the texts say "likely"; "blocked by" only when the same block was seen in
// two failing runs (the call's own lossless signal or an earlier diagnosis, then a diagnosis's re-run), or
// when the program never started. A fix that widens access always reads "if it is meant to …". Calls keep
// running while a tool is out of service: a run that works brings it back.
//
// Attribution (owner decision 2026-12-17): Seatbelt denies from a watched rerun or watched call are
// attributed to FUSHI's setup only when the failure itself points there — its stderr reads like a permission,
// sandbox or OS keychain refusal, or it gives no explanation at all (empty stderr, or a crash/signal with
// nothing printed). When stderr states a self-contained non-permission cause (e.g. a missing path, bad
// revision, usage error, not found), incidental denies are dismissed: no health change, no owner notice, and
// `tool.diagnosis` records the verdict as `own_error`. Lossless call signals (proxy-refused undeclared hosts,
// exit-71 wrapper exec refusal) still count on their own.
//
// The owner's `/fushi fix <tool>` (2026-12-11, ../commands/fix.ts) applies the pack fix a tool's record names
// (`fixFor`): the declarations from its blocks, and FUSHI's last sight of each (`Sighting`: the exact host,
// folder or file, when, on which kind of call), which fushid keeps in memory only, as it does the notice.
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AuditLog } from "../audit/index.ts";
import type { OnceNotices } from "../audit/once.ts";
import type { BuiltCall, RepoSet } from "../manifests/build.ts";
import {
  ATTACH_TIMEOUT_MS,
  CALL_ATTACH_MS,
  type Denial,
  type DenialStream,
  LINES_GRACE_MS,
  type OpenDenialStream,
} from "../manifests/denials.ts";
import { hasControlChar } from "../manifests/passthrough.ts";
import type { RunSignals, ToolResult } from "../manifests/run.ts";
import { KEYCHAIN_PROGRAM, NEVER_RUN, nameableFolder } from "../manifests/sandbox.ts";
import { TOOL_NAME, type ToolSpec } from "../manifests/schema.ts";
import { checkHostPattern, isIpv4, isLoopbackHost, matchesAny, normaliseHost } from "../network/hosts.ts";
import { type Db, putToolHealth, type ToolHealthRow, toolHealthRow } from "../registry/index.ts";
import { secretReadDenies } from "../sessions/profiles.ts";
import { pathFolderRefusal, realishPath, toolFolderRefusal } from "../sessions/writescope.ts";
import { insideFs, sameFsPath, tilde } from "../util/paths.ts";
import { BUNDLED_PACKS } from "./load.ts";

export type HealthState = ToolHealthRow["state"];

/** What a sandbox refused a run, in FUSHI's words (never the tool's). */
export interface Block {
  kind: "keychain" | "credential" | "write" | "host" | "program" | "home" | "git" | "network" | "other";
  /** For the benign set and "the same block" across runs. */
  key: string;
  /** What was refused: "the Keychain", "the credential file ~/.netrc", "the host api.example.com". */
  what: string;
  /** The access in words, after "if it is meant to": "use the Keychain", "reach api.example.com". */
  meant?: string;
  /** The declaration that would allow it, when one can: `keychain: true`, `hosts: [api.example.com]`. */
  fix?: string;
  /**
   * The owner's words, when they need a path or host the tool chose (a write's folder, a file under a
   * credential folder, a refused host): for the owner's notice and `/fushi fix`, never stored in
   * `tool_health` or the audit log.
   */
  owner?: { what: string; meant?: string; fix?: string };
  /**
   * Validated FUSHI observation (owner decision 2026-12-21): a blocked host (lowercase hostname or exact
   * non-loopback IPv4) or an absolute normalised writable folder inside allowed roots. Stripped before
   * persisting to `tool_health` or writing to the audit log.
   */
  observed?: { kind: "host" | "write"; value: string };
  /**
   * Certain from one run: the program never started (the wrapper's exit 71), so nothing else can have stopped
   * it. Every other block is evidence until a second failing run meets it.
   */
  sure?: boolean;
}

/** At most this many blocked host/write observations passed to the pack editor. */
export const OBSERVATION_MAX_ENTRIES = 10;
/** At most this many blocked hosts/folders recorded from a single failing call or audit row (attempt order). */
export const OBSERVATIONS_PER_CALL_CAP = 3;
/** At most this many observations from one tool in the pack editor's 10-entry slice. */
export const OBSERVATIONS_PER_TOOL_EDITOR_CAP = 5;
/** Recent failure observations older than 7 days are dropped. */
export const OBSERVATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum length of an observed hostname (DNS max). */
export const OBSERVATION_HOST_MAX_LEN = 253;
/** Maximum length of an observed writable folder path (matches `ownerPath`). */
export const OBSERVATION_PATH_MAX_LEN = 160;
/** In-memory per-tool observation cap so a spamming tool cannot grow memory unboundedly. */
const OBSERVATIONS_PER_TOOL_CAP = 32;
/** Maximum audit rows scanned when seeding or advancing the bounded audit observation cache. */
const AUDIT_SEED_LIMIT = 1_000;
const AUDIT_INCREMENTAL_LIMIT = 500;
const AUDIT_INCREMENTAL_MAX_PAGES = 20;
/** Maximum cached session-origin lookups (bounded in memory). */
const SESSION_ORIGIN_CACHE_CAP = 256;

/** One validated host or writable folder FUSHI's proxy or sandbox blocked on a recent failing call. */
export interface BlockedObservation {
  tool: string;
  kind: "host" | "write";
  /**
   * For `host`: validated lowercase multi-label hostname (no IP literals, no punycode `xn--`, no loopback).
   * For `write`: validated absolute, normalised folder path inside allowed roots.
   */
  value: string;
  /** ISO timestamp when FUSHI saw the blocked call. */
  at: string;
  /**
   * Where the call that produced this observation came from, in FUSHI's words; undefined when origin cannot
   * be confirmed (e.g. a load-time check or a pre-restart audit row with no matching session row).
   */
  origin?: CallOrigin;
  /** Session that made the call, when known (gates cross-session visibility). */
  sessionId?: string;
  /** Attempt order within a single call or audit row (0 = first), used to break timestamp ties. */
  order?: number;
}

/** Which caller is reading tool health (`show`, `diagnose`, `#served`, or owner-only terminal `doctor`). */
export interface SessionViewer {
  /** The reading chat session's ID, when known. */
  sessionId?: string;
  /** True only for a clean owner DM session (profile "owner", not a job, `!integrity.outside`). */
  cleanOwner?: boolean;
  /** True only for owner-only local terminal views (`fushi doctor`, `daemon.status`), never chat sessions. */
  all?: boolean;
}

/** A tool's current health state, as passed to the pack editor alongside blocked observations. */
export interface ToolHealthSnapshot {
  tool: string;
  state: HealthState;
}

/** FUSHI's own observations for a pack's tools, passed to the pack editor (owner decision 2026-12-21). */
export interface PackObservations {
  tools: readonly ToolHealthSnapshot[];
  blocked: readonly BlockedObservation[];
}

/** Kinds that make a setup verdict; `network` (a direct connection) and `other` are kept for doctor only. */
const VERDICT_KINDS: ReadonlySet<Block["kind"]> = new Set([
  "keychain",
  "credential",
  "write",
  "host",
  "program",
  "home",
  "git",
]);

/** A setup problem or failure as fushid recorded it (`tool_health.reason`): FUSHI's words only. */
export interface HealthReason {
  blocks: Block[];
  /** `blocked`: the same block in two failing runs, or the program never started; else `likely`. */
  certainty: "likely" | "blocked";
  /** How it was seen: the call's own signals, or a diagnosis re-running the check or the call. */
  via: "call" | "check" | "rerun";
  /** The tool worked before a change of FUSHI's version or its pack. */
  regressed?: { fromVersion?: string; toVersion?: string; packChanged?: boolean };
}

/** One tool as `daemon.status` and doctor report it. */
export interface ToolHealthReport {
  tool: string;
  pack?: string;
  state: HealthState;
  since?: string;
  /** FUSHI's line for it (`pack_request show`'s). */
  words: string;
  /** Whether FUSHI can diagnose it: it has a check, is re-runnable, or its calls are watched (`captureCalls`). */
  diagnosable: boolean;
}

/** How often a tool's failures may start a diagnosis on their own. */
export const AUTO_EVERY_MS = 10 * 60_000;
/** How often the owner's request may diagnose one tool. */
export const ASKED_EVERY_MS = 60_000;
/** How long a failed call's input is kept for a diagnosis the owner asks for. */
export const LAST_FAILED_MS = 60 * 60_000;
/**
 * A diagnosis's whole time: the stream's start and every run (a session's call waits for an inline one). A run
 * cut short by it, or timed out, gives no verdict and isn't retried.
 */
export const DIAGNOSIS_MS = 15_000;
/** Benign keys kept per kind of block (only kinds that can be a cause are kept at all). */
const BENIGN_PER_KIND = 8;
/** Notices per tool per day, at most (doctor has the rest). */
const NOTICES_PER_DAY = 3;
/** Load-time checks at once. */
const CHECKS_AT_ONCE = 2;

/**
 * Whether FUSHI may run the tool again without asking (a diagnosis's same-call re-run), from its manifest:
 * not `risky` (each call waits for the owner's tap), no `role` (fushid's code-host writes), not `passthrough`
 * (its argv is the session's), and either `idempotent: true` (the pack author's promise that a second run is
 * harmless) or no `hosts`, no `writable` and no `keychain` (its sandbox lets it change nothing but its own temp
 * folder).
 */
export function rerunnable(spec: ToolSpec): boolean {
  if (spec.risky || spec.role || spec.passthrough) return false;
  if (spec.idempotent === true) return true;
  // The Keychain is writable too (`security` can add an item): only an idempotent tool runs again with it.
  return spec.hosts.length === 0 && (spec.writable ?? []).length === 0 && spec.keychain !== true;
}

/** The tool's check as a call: its own program and sandbox, the check's fixed arguments, a small capture. */
export function checkSpec(spec: ToolSpec): ToolSpec | undefined {
  const c = spec.check;
  const program = spec.command[0];
  // The schema refuses a check on these; never run one regardless.
  if (!c || program === undefined || spec.risky || spec.role) return undefined;
  const {
    output: _o,
    selectLines: _s,
    retry: _r,
    errorTokens: _e,
    passthrough: _p,
    role: _ro,
    window: _w,
    fresh: _f,
    ...rest
  } = spec;
  return {
    ...rest,
    args: {},
    command: [program, ...c.args],
    timeoutMs: c.timeoutMs,
    okExitCodes: c.okExitCodes,
    cap: { bytes: 4096, lines: 40 },
    risky: false,
  };
}

/** One part of a path FUSHI names to the owner: plain characters, at most one space (`Application Support`). */
const PLAIN_PART = /^[A-Za-z0-9._@+-]+(?: [A-Za-z0-9._@+-]+)?$/;

/**
 * A path the tool chose, as the owner may read it: absolute, at most 160 characters, every part plain and at
 * most 40 characters (no sentence fits). Otherwise undefined, and the owner's notice names no path.
 */
export function ownerPath(p: string): string | undefined {
  if (!p.startsWith("/") || p.length > OBSERVATION_PATH_MAX_LEN || !nameableFolder(p)) return undefined;
  const parts = p.split("/").slice(1);
  return parts.every((x) => x.length <= 40 && PLAIN_PART.test(x)) ? p : undefined;
}

/** Where a call came from, in FUSHI's words (reused on `/fushi fix` and pack-editor cards). */
export function originWords(o: CallOrigin): string {
  const kind =
    o.kind === "owner"
      ? "an owner conversation"
      : o.kind === "group"
        ? "a group conversation"
        : o.kind === "coding"
          ? "a coding session"
          : "a job run";
  return o.outside ? `${kind} that had read outside content` : kind;
}

/** Whether `o` is confirmed to be a clean owner DM conversation (not marked, not group/coding/job). */
export function isCleanOwnerOrigin(o: CallOrigin | undefined): boolean {
  return o !== undefined && o.kind === "owner" && !o.outside;
}

/** Ranking tier: 0 = clean owner, 1 = marked owner, 2 = group/coding/job or unknown. */
function originTier(o: CallOrigin | undefined): number {
  if (o === undefined) return 2;
  if (o.kind === "owner") return o.outside ? 1 : 0;
  return 2;
}

/**
 * Whether `viewer` may read an observed host or folder name given ALL fresh copies recorded for that value
 * across `#seen`, `#observations`, and `#auditCache` (F1, V1):
 * - Local owner terminal (`viewer.all`, e.g. `fushi doctor`): always.
 * - Same chat session (`viewer.sessionId === m.sessionId` for any copy): that chat already made the call.
 * - Another clean owner chat (`viewer.cleanOwner`): ONLY when EVERY copy is confirmed clean owner (the
 *   least-trusted copy wins on disagreement so a steered or unverified call never masquerades as clean).
 * Everything else is withheld so attacker-steered host/folder names never reach a clean session and
 * private hosts never leak across sessions into a marked one.
 */
function observationsVisibleTo(
  matches: ReadonlyArray<{ origin?: CallOrigin; sessionId?: string }>,
  viewer: SessionViewer | undefined,
): boolean {
  if (!viewer || matches.length === 0) return false;
  if (viewer.all) return true;
  if (
    viewer.sessionId !== undefined &&
    matches.some((m) => m.sessionId !== undefined && m.sessionId === viewer.sessionId)
  ) {
    return true;
  }
  return viewer.cleanOwner === true && matches.every((m) => isCleanOwnerOrigin(m.origin));
}

function parseAuditOrigin(raw: unknown): CallOrigin | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const o = raw as { kind?: unknown; outside?: unknown };
  if (
    (o.kind === "owner" || o.kind === "group" || o.kind === "coding" || o.kind === "job") &&
    typeof o.outside === "boolean"
  ) {
    return { kind: o.kind, outside: o.outside };
  }
  return undefined;
}

/**
 * Validates a host refused by FUSHI's proxy according to pack `HostPattern` rules (non-wildcard): accepts
 * FQDNs, single-label intranet names (`wiki`), `localhost`, and exact IPv4 literals — used for the owner's
 * notice and `/fushi fix`, never for sessions or the pack editor (which use the stricter `validObservedHost`).
 */
export function validPackHost(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > OBSERVATION_HOST_MAX_LEN) return undefined;
  if (hasControlChar(raw) || /[\s[\]:/*]/.test(raw)) return undefined;
  const h = normaliseHost(raw);
  if (h === "" || h.length > OBSERVATION_HOST_MAX_LEN) return undefined;
  const c = checkHostPattern(h);
  if (!c.ok || c.kind === "wildcard") return undefined;
  return h;
}

/**
 * Validates an observed blocked host for sessions and FUSHI's pack editor (owner decision 2026-12-21):
 * lowercase multi-label ASCII hostname, no wildcards, no IP literals (the proxy records no port and pack
 * `hosts` opens all ports on an IP), no punycode `xn--` labels (homoglyph risk), no loopback/link-local,
 * no ports/paths/URLs/whitespace/control chars, at most `OBSERVATION_HOST_MAX_LEN` chars.
 */
export function validObservedHost(raw: string): string | undefined {
  const h = validPackHost(raw);
  if (h === undefined || !h.includes(".")) return undefined;
  if (isIpv4(h) || isLoopbackHost(h)) return undefined;
  if (h.split(".").some((label) => label.startsWith("xn--"))) return undefined;
  return h;
}

export interface ObservationHomes {
  home: string;
  fushiHome: string;
  /** Owner's shell PATH (optional): folders on PATH or holding one are refused just as `writeScope` does (N2). */
  ownerPath?: string;
  /** Process PATH override for tests (defaults to `process.env.PATH`). */
  pathEnv?: string;
}

function hasSymlinkUnderHome(path: string, home: string): boolean {
  const h = resolve(home);
  for (let d = resolve(path); d.length > h.length && !sameFsPath(d, h); d = dirname(d)) {
    try {
      if (lstatSync(d).isSymbolicLink()) return true;
    } catch {}
  }
  return false;
}

/**
 * Validates an observed blocked writable folder from FUSHI's sandbox (owner decision 2026-12-21): strictly
 * absolute, normalised (no `.`/`..`/trailing slash), plain segments (`ownerPath`, at most
 * `OBSERVATION_PATH_MAX_LEN` chars), not a symlink or under a symlink, inside allowed roots
 * (`toolFolderRefusal` on both lexical and resolved real paths), and not on or holding any PATH folder
 * (`pathFolderRefusal`, matching `writeScope` in N2).
 */
export function validObservedPath(raw: string, o: ObservationHomes): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > OBSERVATION_PATH_MAX_LEN) return undefined;
  if (!raw.startsWith("/")) return undefined;
  const norm = resolve(raw);
  if (norm !== raw) return undefined;
  const plain = ownerPath(norm);
  if (plain === undefined) return undefined;
  if (toolFolderRefusal(plain, o.home, o.fushiHome) !== undefined) return undefined;
  if (hasSymlinkUnderHome(plain, o.home)) return undefined;
  const realHome = realishPath(o.home);
  const realFushi = realishPath(o.fushiHome);
  const realPlain = realishPath(plain);
  if (toolFolderRefusal(realPlain, realHome, realFushi) !== undefined) return undefined;
  const pathDirs = [o.pathEnv ?? process.env.PATH, o.ownerPath];
  if (pathFolderRefusal(plain, o.home, pathDirs) !== undefined) return undefined;
  if (pathFolderRefusal(realPlain, realHome, pathDirs) !== undefined) return undefined;
  return plain;
}

/**
 * Validates, age-filters (last 7 days), deduplicates (keeping the LEAST-trusted origin when sources disagree
 * on the same `(tool, kind, value)` so a steered call never masquerades as clean, V1; then defined origin at
 * equal tier, newest timestamp, earliest call attempt order) and ranks blocked observations (clean owner
 * values first, F5) without the 10-entry editor truncation.
 */
export function dedupeObservations(
  entries: readonly BlockedObservation[],
  now: Date,
  homes: ObservationHomes,
): BlockedObservation[] {
  const nowMs = now.getTime();
  const cutoff = nowMs - OBSERVATION_MAX_AGE_MS;
  const best = new Map<
    string,
    { obs: BlockedObservation; tier: number; ms: number; order: number; seq: number }
  >();
  let seq = 0;
  for (const e of entries) {
    if (typeof e.tool !== "string" || !TOOL_NAME.test(e.tool)) continue;
    const ms = Date.parse(e.at);
    if (!Number.isFinite(ms) || ms < cutoff || ms > nowMs + 5 * 60_000) continue;
    const value =
      e.kind === "host"
        ? validObservedHost(e.value)
        : e.kind === "write"
          ? validObservedPath(e.value, homes)
          : undefined;
    if (value === undefined) continue;
    const tier = originTier(e.origin);
    const order = e.order ?? Number.MAX_SAFE_INTEGER;
    const key = `${e.tool}\0${e.kind}\0${value}`;
    const prev = best.get(key);
    const iso = new Date(ms).toISOString();
    const obs: BlockedObservation = {
      tool: e.tool,
      kind: e.kind,
      value,
      at: iso,
      ...(e.origin ? { origin: e.origin } : {}),
      ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
      ...(e.order !== undefined ? { order: e.order } : {}),
    };
    const sameTierBetter =
      prev !== undefined &&
      tier === prev.tier &&
      ((prev.obs.origin === undefined && obs.origin !== undefined) ||
        ((prev.obs.origin !== undefined) === (obs.origin !== undefined) &&
          (ms > prev.ms || (ms === prev.ms && order < prev.order))));
    const better = !prev || tier > prev.tier || sameTierBetter;
    if (better) best.set(key, { obs, tier, ms, order, seq: seq++ });
  }
  return [...best.values()]
    .sort((a, b) => a.tier - b.tier || b.ms - a.ms || a.order - b.order || a.seq - b.seq)
    .map((x) => x.obs);
}

/**
 * Validates, deduplicates, age-filters (last 7 days), ranks (clean owner calls first, newest first, call
 * attempt order) and caps (`OBSERVATIONS_PER_TOOL_EDITOR_CAP` per tool, `OBSERVATION_MAX_ENTRIES` total)
 * blocked observations for the pack editor. Pure: safe at both collection and pack-editor boundaries.
 */
export function filterObservations(
  entries: readonly BlockedObservation[],
  now: Date,
  homes: ObservationHomes,
): BlockedObservation[] {
  const ranked = dedupeObservations(entries, now, homes);
  const perTool = new Map<string, number>();
  const out: BlockedObservation[] = [];
  for (const obs of ranked) {
    if (out.length >= OBSERVATION_MAX_ENTRIES) break;
    const count = perTool.get(obs.tool) ?? 0;
    if (count >= OBSERVATIONS_PER_TOOL_EDITOR_CAP) continue;
    perTool.set(obs.tool, count + 1);
    out.push(obs);
  }
  return out;
}

const VALID_HEALTH_STATES = new Set<HealthState>(["unknown", "working", "setup", "failing"]);

/** Formats an observation's UTC timestamp for the editor prompt and the owner's card (`YYYY-MM-DD HH:MM UTC`). */
export function formatObservedAt(at: string): string {
  const ms = Date.parse(at);
  const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : at;
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Formats validated observations for the pack editor's labelled `observations` block; undefined when empty. */
export function formatPackObservations(obs: PackObservations, home: string): string | undefined {
  const tools = obs.tools.filter((t) => TOOL_NAME.test(t.tool) && VALID_HEALTH_STATES.has(t.state));
  if (obs.blocked.length === 0 && tools.every((t) => t.state === "unknown")) return undefined;
  const byTool = new Map<string, BlockedObservation[]>();
  for (const b of obs.blocked) {
    const l = byTool.get(b.tool) ?? [];
    l.push(b);
    byTool.set(b.tool, l);
  }
  const formatItem = (b: BlockedObservation) => {
    const when = formatObservedAt(b.at);
    const shown = b.kind === "write" ? tilde(b.value, home) : b.value;
    const from = b.origin ? `, from ${originWords(b.origin)}` : ", from an earlier call (origin unknown)";
    return `  - blocked ${b.kind === "host" ? "host" : "write folder"}: ${shown} (seen ${when}${from})`;
  };
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const t of tools) {
    seen.add(t.tool);
    lines.push(`- ${t.tool}: health=${t.state}`);
    for (const b of byTool.get(t.tool) ?? []) lines.push(formatItem(b));
  }
  for (const [tool, items] of byTool) {
    if (seen.has(tool)) continue;
    lines.push(`- ${tool}: health=unknown`);
    for (const b of items) lines.push(formatItem(b));
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Entries of `secretReadDenies` that are folders when they aren't there to look at. */
const SECRET_FOLDERS = [".config/gcloud", ".gnupg", ".password-store"];

function isFolder(path: string, home: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return SECRET_FOLDERS.some((f) => path === join(home, f));
  }
}

/**
 * A denial the sandbox reported (the kernel or sandboxd), as FUSHI's block (./denials.ts tags). The session's words come from FUSHI's
 * own lists only (the Keychain, a `secretReadDenies` entry, `NEVER_RUN`); a path the tool chose reaches only
 * the owner's notice, and only when plain (`ownerPath`).
 */
export function blockOf(d: Denial, o: ObservationHomes): Block {
  const home = resolve(o.home);
  const fushiHome = resolve(o.fushiHome);
  const keychainBlock: Block = KEYCHAIN_BLOCK;
  const homeBlock: Block = {
    kind: "home",
    key: "home",
    what: "FUSHI's own files (no declaration allows them)",
  };
  const target = d.target.split("\n")[0] ?? "";
  const plain = ownerPath(target);
  switch (d.tag) {
    case "keychain":
      return keychainBlock;
    case "program": {
      if (target === KEYCHAIN_PROGRAM) return keychainBlock;
      if (NEVER_RUN.includes(target))
        return {
          kind: "program",
          key: `program:${target}`,
          what: `running ${target} (no declaration allows it)`,
        };
      return {
        kind: "program",
        key: `program:${plain ?? "?"}`,
        what: "running a program its sandbox doesn't let it run",
        ...(plain ? { owner: { what: `running \`${tilde(plain, home)}\`` } } : {}),
      };
    }
    case "read": {
      if (insideFs(target, fushiHome)) return homeBlock;
      if (insideFs(target, join(home, "Library", "Keychains")) || insideFs(target, "/Library/Keychains"))
        return keychainBlock;
      const entry = secretReadDenies(home).find((x) => insideFs(target, x));
      if (entry !== undefined) {
        const named = tilde(entry, home);
        if (!isFolder(entry, home))
          return {
            kind: "credential",
            key: `credential:${named}`,
            what: `the credential file ${named}`,
            meant: `read ${named}`,
            fix: `credentials: [${named}]`,
          };
        // A folder of credentials: `credentials` names files, which the tool chose here.
        const file = plain && plain !== entry ? tilde(plain, home) : undefined;
        return {
          kind: "credential",
          key: `credential:${named}`,
          what: `a credential file under ${named}`,
          ...(file
            ? {
                owner: {
                  what: `the credential file \`${file}\``,
                  meant: `read ${file}`,
                  fix: `credentials: [${file}]`,
                },
              }
            : {}),
        };
      }
      return {
        kind: "other",
        key: `read:${plain ? tilde(plain, home) : "?"}`,
        what: "reading a file",
        ...(plain ? { owner: { what: `reading \`${tilde(plain, home)}\`` } } : {}),
      };
    }
    case "write": {
      if (insideFs(target, fushiHome)) return homeBlock;
      const folder = plain ? dirname(plain) : undefined;
      const named = folder ? tilde(folder, home) : undefined;
      const base: Block = {
        kind: "write",
        key: `write:${named ?? "?"}`,
        what: "writing outside its declared folders",
      };
      if (!folder || !named) return base;
      const why =
        toolFolderRefusal(folder, home, fushiHome) ??
        pathFolderRefusal(folder, home, [o.pathEnv ?? process.env.PATH, o.ownerPath]);
      const valid = why === undefined ? validObservedPath(folder, o) : undefined;
      return {
        ...base,
        owner:
          why === undefined
            ? { what: `writing in \`${named}\``, meant: `write in ${named}`, fix: `writable: [${named}]` }
            : { what: `writing in \`${named}\` (no declaration allows it: ${why})` },
        ...(valid !== undefined ? { observed: { kind: "write" as const, value: valid } } : {}),
      };
    }
    case "home-write":
      return homeBlock;
    case "git-write":
      return { kind: "git", key: "git", what: "writing a git folder (no declaration allows it)" };
    case "network":
      return { kind: "network", key: "network", what: "a direct connection, not through FUSHI's proxy" };
    default:
      return { kind: "other", key: `other:${d.op}`, what: d.op };
  }
}

/** The blocks of a call's free signals: refused hosts, and a program denied its start. */
export function signalBlocks(s: RunSignals | undefined): Block[] {
  if (!s) return [];
  const out: Block[] = [];
  // The wrapper couldn't start the program (exit 71): which program says why. `security` is the Keychain's
  // (`keychain: true` allows it); `launchctl` and a program in FUSHI's home no declaration allows.
  if (s.startDenied === "Operation not permitted") {
    const program = s.startProgram;
    if (program === KEYCHAIN_PROGRAM) out.push({ ...KEYCHAIN_BLOCK, sure: true });
    else if (program !== undefined && NEVER_RUN.includes(program))
      out.push({
        kind: "program",
        key: `program:${program}`,
        what: `running ${program} (no declaration allows it)`,
        sure: true,
      });
    else
      out.push({
        kind: "program",
        key: "start",
        what: "starting its program (it is in a place no tool may run from)",
        sure: true,
      });
  }
  // Proxy-refused hosts: `owner` accepts any pack-valid host (localhost, single-label names, exact IPv4,
  // FQDNs) so owner notices and `/fushi fix` never drop pack-allowed hosts; `observed` uses the stricter
  // `validObservedHost` for sessions and FUSHI's pack editor.
  for (const raw of s.deniedHosts.slice(0, 4)) {
    const packHost = validPackHost(raw);
    const obsHost = validObservedHost(raw);
    out.push({
      kind: "host",
      key: `host:${packHost ?? raw}`,
      what: "a host its pack doesn't declare",
      ...(packHost !== undefined
        ? { owner: { what: `the host ${packHost}`, meant: `reach ${packHost}`, fix: `hosts: [${packHost}]` } }
        : {}),
      ...(obsHost !== undefined ? { observed: { kind: "host" as const, value: obsHost } } : {}),
    });
  }
  return out;
}

/** The Keychain, in FUSHI's words: a sandbox line, `security` refused, or the Keychains' files. */
const KEYCHAIN_BLOCK: Block = {
  kind: "keychain",
  key: "keychain",
  what: "the Keychain",
  meant: "use the Keychain",
  fix: "keychain: true",
};

/**
 * Generic permission / sandbox / OS keychain failure patterns shared across tool-health attribution (owner
 * decision 2026-12-17). Seatbelt denies on a failing run are attributed to FUSHI's setup only when the
 * failure's stderr matches one of these patterns or gives no explanation at all (empty stderr, or a crash or
 * signal with nothing printed). Everything else with non-empty stderr (missing path, bad revision, usage
 * error, remote 403/404, login error, etc.) is treated as the call's own error so incidental Seatbelt denies
 * never raise a false `setup` alarm.
 *
 * Kept as a small permission allowlist in one place rather than an endless tool-specific list of "own error"
 * patterns, and phrase-anchored (e.g. "sandbox violation" / "denied by sandbox", not bare "sandbox") so a
 * missing file path such as `src/sandbox.ts` does not match.
 */
const PERMISSION_PATTERNS: readonly string[] = [
  // POSIX / OS permission and read-only filesystem messages and errno codes.
  "operation not permitted",
  "permission denied",
  "read-only file ?system",
  "\\bEPERM\\b",
  "\\bEACCES\\b",
  "\\bEROFS\\b",
  // macOS Seatbelt / sandbox wording (phrase-anchored so paths naming "sandbox" do not match).
  "sandbox[- ]exec",
  "sandbox (?:violation|denied|blocked|restriction|policy|profile|error|refused|prevent\\w*)",
  "(?:denied|blocked|refused|restricted|prevented|not permitted|disallowed) by (?:the )?sandbox",
  // OS keychain / keyring refusal by the sandbox.
  "(?:keychain|keyring) (?:access|denied|blocked|locked|unavailable|error)",
  "(?:cannot|can't|could not|couldn't|failed to|unable to) (?:access|open|read|unlock|query|use) (?:the )?(?:keychain|keyring)",
  "\\berrSec[A-Za-z]+\\b",
  "\\bSecKeychain[A-Za-z]*\\b",
];

/** Matches stderr that itself points at a permission, sandbox or OS keychain failure. */
export const PERMISSION_FAILURE = new RegExp(PERMISSION_PATTERNS.join("|"), "i");

/**
 * Whether a failed run's stderr points at a sandbox/permission failure (or gives no explanation at all).
 * Returns false when stderr states a self-contained non-permission cause (the call's own error).
 */
export function stderrPointsToSandbox(stderr: string): boolean {
  const trimmed = stderr.trim();
  return trimmed === "" || PERMISSION_FAILURE.test(trimmed);
}

/**
 * Trailing bracketed annotations `runTool` appends to `ToolResult.reason`. Stripped when falling back from
 * `signals.stderr` to `result.reason` so FUSHI's own wording (e.g. "The runner's sandbox ...") never tricks
 * attribution into thinking the tool's stderr mentioned the sandbox.
 */
const RUNNER_NOTES =
  /(?: \[(?:The runner's sandbox [^\]]+|matched: [^\]]+|not retried: [^\]]+|tried \d+ times, retrying after [^\]]+|[^\]]+ also tried to reach [^\]]+)\])+$/;

/**
 * Extracts the failure's stderr/explanation text from a failed run's signals and result. Prefers raw
 * `signals.stderr` (populated by `runTool`, including for `output.reduce` tools whose `result.reason` hides
 * stderr); falls back to the detail after `exited with code <N>` / `killed by <SIG>` in `result.reason`
 * (returning "" when there is only the bare exit/signal summary, i.e. empty stderr).
 */
function runStderr(result: ToolResult, signals: RunSignals | undefined): string {
  if (signals?.stderr !== undefined) return signals.stderr;
  const clean = (result.reason ?? "").replace(RUNNER_NOTES, "").trim();
  if (clean === "") return "";
  const m =
    /^(?:exited with code -?\d+|killed by [A-Za-z0-9_+.-]+|timed out after [0-9.]+s)(?:: ([\s\S]*))?$/.exec(
      clean,
    );
  return m ? (m[1] ?? "").trim() : clean;
}

/** One diagnosis: how it re-ran the tool, how that went, and the blocks seen in its failing runs. */
export interface Diagnosis {
  via: "check" | "rerun";
  /** The last run's outcome; undefined when nothing ran (stopped, refused before a run). */
  outcome?: ToolResult["outcome"];
  /** Blocks seen in failing runs, verdict kinds first. */
  blocks: Block[];
  /** Blocks seen in a run that worked (never a cause). */
  benign: Block[];
  /** Whether the sandbox's lines could be read (the stream attached). */
  watched: boolean;
  runs: number;
  /** A reload replaced the manifest before a run: no verdict. */
  stale?: boolean;
  /** The failing run's stderr stated a non-permission cause (incidental Seatbelt denies dismissed). */
  ownError?: boolean;
}

export interface ToolHealthOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  /** The owner's DM. */
  notify: (text: string) => void;
  notices: OnceNotices;
  /** This fushid's version, for regressions across upgrades. */
  version: string | undefined;
  homes: { home: string; fushiHome: string };
  /** Owner's shell PATH (optional): refuses observed writable folders on PATH, matching `writeScope` (N2). */
  ownerPath?: () => string | undefined;
  /** The tool's pack and its hash. */
  packOf: (tool: string) => { name: string; hash?: string } | undefined;
  /** The loaded tools now. */
  tools: () => readonly ToolSpec[];
  /**
   * Runs a tool for fushid as the runner runs a session's call (its real sandbox), auditing under `kind`;
   * `signals` hears the run's signals; `repos`: the repos it may read (a re-run: its call's own; a check: none).
   */
  run: (
    spec: ToolSpec,
    args: unknown,
    o: {
      kind: string;
      signal: AbortSignal;
      signals: (s: RunSignals) => void;
      repos: RepoSet;
      /** Each try's nonce, before its child starts (the diagnosis's stream expects it). */
      tagged: (nonce: string) => void;
      /** A re-run: the call exactly as it ran (run.ts `RunOptions.built`). */
      built?: BuiltCall;
    },
  ) => Promise<ToolResult>;
  openStream: OpenDenialStream;
  /**
   * Whether a call of a tool FUSHI can't otherwise diagnose gets a stream of its own around it (`config.yaml`
   * `toolHealth.captureCalls`, read live; macOS only). Absent: never.
   */
  captureCalls?: () => boolean;
  /** How long a watched call waits for its reader's header (default `CALL_ATTACH_MS`). */
  callAttachMs?: number;
  /**
   * The key of the hashes `tool_health` keeps instead of a block's own words (a path or a host the tool
   * chose): the registry's key. Default: one per process (tests).
   */
  secret?: () => Buffer;
  /** A diagnosis's whole time, stream and runs (default `DIAGNOSIS_MS`). */
  diagnosisMs?: number;
  /** The kill switch. */
  stopped: () => boolean;
  now?: () => Date;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** A call's own stream (`ToolHealth.watchCall`). */
export interface CallWatch {
  /** A try's nonce, before its child starts (run.ts `RunOptions.tagged`). */
  tagged(nonce: string): void;
  /** The call's sandbox lines, once it ended (`outcome`: a failure's are waited for). */
  finish(outcome: ToolResult["outcome"]): Promise<Denial[]>;
  /** Stops the stream. Idempotent; always called, whatever happened. */
  close(): void;
}

/** Where a call came from, as `/fushi fix`'s card names it (src/core/commands/fix.ts): FUSHI's words only. */
export interface CallOrigin {
  /** An owner conversation, a group's, a coding session's, or a job run. */
  kind: "owner" | "group" | "coding" | "job";
  /** Its conversation had read outside content when it made the call. */
  outside: boolean;
}

/** The session's context for a call's result. */
export interface CallContext {
  /** An owner session (not a group, not a job run): its text names the cause and the fix. */
  owner: boolean;
  signal: AbortSignal;
  /** The repos the call could read (a group's are fewer): a re-run of it reads no more. */
  repos?: RepoSet;
  /** The session that made the call: only it may have FUSHI re-run its call (`pack_request diagnose`). */
  sessionId?: string;
  /** Where the call came from, for `/fushi fix`'s evidence (kept in memory only). */
  origin?: CallOrigin;
}

/**
 * One block of a tool's current problem as FUSHI last saw it, for `/fushi fix` (owner decision 2026-12-11):
 * the block with the owner's detail (the exact host, folder or file), when and how. Kept in fushid's memory
 * only, like the owner's notice: `tool_health` never holds a path or host the tool chose, so a restart
 * forgets it until the tool is seen blocked again.
 */
export interface Sighting {
  block: Block;
  /** When (ISO). */
  at: string;
  /** A session's call, FUSHI's run of the tool's check, or its re-run of the same call. */
  via: HealthReason["via"];
  /** The call it was seen on, or whose failure started the diagnosis; none for a check at load. */
  origin?: CallOrigin;
  /** The session that made the call, when known (gates cross-session visibility). */
  sessionId?: string;
}

/** A declaration that fixes one block, as `/fushi fix` applies it. */
export interface FixItem {
  /** `keychain: true`, `hosts: [api.example.com]`: the owner's words, exact. */
  fix: string;
  /** What was refused, exactly: "the Keychain", "the host api.example.com". */
  what: string;
  /** After "if it is meant to": "use the Keychain", "reach api.example.com". */
  meant: string;
  /** FUSHI's last sight of the block, when it has one since its start. */
  seen?: Sighting;
  /** Certain: the program never started. */
  sure?: boolean;
}

/**
 * What `/fushi fix <tool>` applies (owner decision 2026-12-11), from fushid's own health record of the tool:
 * the declarations its pack can make, as `pack_request change` operations (`fixOps`), with what FUSHI saw.
 */
export interface FixFinding {
  ok: true;
  tool: string;
  pack: string;
  ops: Array<{ op: "set" | "add"; tool: string; path: string[]; value: unknown }>;
  items: FixItem[];
  certainty: HealthReason["certainty"];
  /** The record's `since`. */
  since: string;
  /** Blocks of the same problem no declaration allows, in FUSHI's words: the fix may not be enough. */
  others: string[];
  /** The tool has no problem of its own: it runs the same program as `of`, which was kept from the Keychain. */
  sibling?: { of: string };
}

/** Why `/fushi fix <tool>` has nothing to apply, in plain words for the owner. */
export interface FixRefusal {
  ok: false;
  why: "unknown-tool" | "no-record" | "working" | "unchecked" | "no-fix" | "bundled" | "detail-lost";
  text: string;
  pack?: string;
}

/** Tracks each tool's health; see the header. */
export class ToolHealth {
  readonly #o: ToolHealthOptions;
  #abort = new AbortController();
  #closed = false;
  /** A running diagnosis per tool: later failures wait for it. */
  readonly #running = new Map<string, Promise<Diagnosis | undefined>>();
  /** When a diagnosis last started on its own, and when the owner last asked for one, per tool. */
  readonly #autoAt = new Map<string, number>();
  readonly #askedAt = new Map<string, number>();
  /** Whether a diagnosis ran in the tool's current state (one automatic one per state). */
  readonly #diagnosedIn = new Map<string, HealthState>();
  /** A failed call's input, for a diagnosis the owner asks for. */
  /** A failed call as it ran, by session and tool (`lastKey`), for a diagnosis its own session asks for. */
  readonly #lastFailed = new Map<
    string,
    { built: BuiltCall; key: string; repos: RepoSet; at: number; origin?: CallOrigin; sessionId?: string }
  >();
  #secret: Buffer | undefined;
  /** Notices sent per tool in the last day. */
  readonly #sent = new Map<string, number[]>();
  /** Tools whose benign set was seeded from the audit log this process. */
  readonly #seeded = new Set<string>();
  /** Calls watched by a stream of their own, and those that ran without one (its stream didn't attach). */
  readonly #capture = {
    watched: 0,
    missed: 0,
    lastMiss: undefined as { at: string; why: string } | undefined,
  };
  /**
   * Per tool FUSHI judges from its calls: how many were watched and missed, its last failure (whether that call
   * was watched), and why its last call ran without a reader, in FUSHI's fixed words (`missWords`).
   */
  readonly #calls = new Map<string, ToolCalls>();
  /**
   * What FUSHI saw of each block of a tool's current problem, by tool, then the block's hashed key: the owner's
   * detail and the call, for `/fushi fix`'s card. Memory only (see `Sighting`).
   */
  readonly #seen = new Map<string, Map<string, Sighting>>();
  /**
   * Recent validated blocked host and write-folder observations per tool (owner decision 2026-12-21): keyed
   * by `(kind, value, sessionId)` so steered/group calls cannot overwrite or evict clean owner observations;
   * bounded in memory to `OBSERVATIONS_PER_TOOL_CAP` per tool.
   */
  readonly #observations = new Map<string, Map<string, BlockedObservation>>();
  /** Bounded incremental cache of recent failed `tool.call` audit rows' proxy-refused hosts (F7). */
  #auditSeeded = false;
  #auditMaxId = 0;
  readonly #auditCache = new Map<string, Array<{ auditId: number; obs: BlockedObservation }>>();
  /** Per-tool clear marks (N1): observations from before a tool worked or changed pack are dropped. */
  readonly #clearedAt = new Map<string, number>();
  readonly #clearedAuditId = new Map<string, number>();
  /**
   * Bounded cache of confirmed NON-clean `session_id -> CallOrigin` lookups from `sessions` (V1).
   * Clean owner answers are NEVER cached because `outside_content` can flip 0 -> 1 under `whenMarked: keep`.
   */
  readonly #sessionOrigins = new Map<string, CallOrigin>();

  constructor(o: ToolHealthOptions) {
    this.#o = o;
  }

  /** Stops for good: a running check or diagnosis is killed, and none starts. */
  close(): void {
    this.#closed = true;
    this.#abort.abort();
  }

  /** The kill switch: running checks and diagnoses are killed; later ones run once FUSHI is started again. */
  interrupt(): void {
    this.#abort.abort();
    if (!this.#closed) this.#abort = new AbortController();
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  #row(tool: string): ToolHealthRow {
    return (
      toolHealthRow(this.#o.db, tool) ?? {
        tool,
        state: "unknown",
        since: this.#now().toISOString(),
        benign: [],
      }
    );
  }

  /**
   * A block's key as `tool_health` keeps it: its kind, then a keyed hash of the rest (`keychain` stays as
   * it is), so no path or host a tool chose is stored, yet the same block always gives the same key.
   */
  #hk(key: string): string {
    const i = key.indexOf(":");
    if (i < 0) return key;
    if (!this.#secret) {
      const base = this.#o.secret?.() ?? randomBytes(32);
      this.#secret = Buffer.from(hkdfSync("sha256", base, Buffer.alloc(0), "fushi tool health keys", 32));
    }
    return `${key.slice(0, i)}:${createHmac("sha256", this.#secret).update(key).digest("hex").slice(0, 24)}`;
  }

  /** The benign keys of `tool` (hashed): from its row, seeded once from the last 30 days' good calls' refused hosts. */
  #benign(tool: string): Set<string> {
    const row = this.#row(tool);
    const keys = new Set(row.benign);
    if (!this.#seeded.has(tool)) {
      this.#seeded.add(tool);
      const since = new Date(this.#now().getTime() - 30 * 86_400_000).toISOString();
      try {
        const rows = this.#o.db
          .prepare(
            `SELECT refs FROM audit WHERE kind = 'tool.call' AND decision = 'ok' AND at >= ?
               AND json_extract(refs, '$.tool') = ? AND json_extract(refs, '$.deniedHosts') IS NOT NULL
             ORDER BY audit_id DESC LIMIT 200`,
          )
          .all(since, tool) as Array<{ refs: string }>;
        for (const r of rows) {
          const hosts = (JSON.parse(r.refs) as { deniedHosts?: unknown }).deniedHosts;
          if (Array.isArray(hosts))
            for (const h of hosts) if (typeof h === "string") keys.add(this.#hk(`host:${h}`));
        }
      } catch {}
      if (keys.size > row.benign.length) putToolHealth(this.#o.db, { ...row, benign: capBenign([...keys]) });
    }
    return keys;
  }

  /** Whether `b` is benign for this tool (met on a run that worked). */
  #isBenign(benign: ReadonlySet<string>, b: Block): boolean {
    return benign.has(this.#hk(b.key));
  }

  #learnBenign(tool: string, blocks: readonly Block[]): void {
    const causes = blocks.filter((b) => VERDICT_KINDS.has(b.kind));
    if (causes.length === 0) return;
    const row = this.#row(tool);
    const keys = new Set(row.benign);
    const before = keys.size;
    for (const b of causes) keys.add(this.#hk(b.key));
    if (keys.size > before) putToolHealth(this.#o.db, { ...row, benign: capBenign([...keys]) });
  }

  /** The reason as `tool_health` keeps it: FUSHI's words for the session, hashed keys, no owner detail. */
  #stored(reason: HealthReason): HealthReason {
    return {
      ...reason,
      blocks: reason.blocks.map(({ owner: _o, observed: _ob, ...b }) => ({ ...b, key: this.#hk(b.key) })),
    };
  }

  /** Clears cached and in-memory observations for `tool` (on `#worked` or pack/version change, N1). */
  #clearObservations(tool: string): void {
    this.#observations.delete(tool);
    this.#auditCache.delete(tool);
    this.#clearedAt.set(tool, this.#now().getTime());
    try {
      const r = this.#o.db.prepare("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit").get() as
        | { m?: number }
        | undefined;
      this.#clearedAuditId.set(tool, Math.max(this.#auditMaxId, Number(r?.m ?? 0)));
    } catch {
      this.#clearedAuditId.set(tool, this.#auditMaxId);
    }
  }

  #homes(): ObservationHomes {
    const ownerPath = this.#o.ownerPath?.();
    return ownerPath !== undefined ? { ...this.#o.homes, ownerPath } : this.#o.homes;
  }

  /**
   * Records one validated blocked host or write-folder observation in memory, bounded per tool.
   * Keyed by `(kind, value, sessionId)` so another chat cannot overwrite a clean owner call's observation,
   * and evicts lower-trust (non-owner / marked / unknown) entries first so steered calls cannot crowd out
   * clean owner observations (F5).
   */
  #recordObservation(
    tool: string,
    kind: "host" | "write",
    rawValue: string,
    at: string,
    origin?: CallOrigin,
    sessionId?: string,
    order?: number,
  ): void {
    const value = kind === "host" ? validObservedHost(rawValue) : validObservedPath(rawValue, this.#homes());
    if (value === undefined) return;
    let map = this.#observations.get(tool);
    if (!map) {
      map = new Map();
      this.#observations.set(tool, map);
    }
    const key = `${kind}\0${value}\0${sessionId ?? ""}`;
    const prev = map.get(key);
    const mergedOrigin = prev && originTier(prev.origin) > originTier(origin) ? prev.origin : origin;
    map.delete(key);
    map.set(key, {
      tool,
      kind,
      value,
      at,
      ...(mergedOrigin ? { origin: mergedOrigin } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(order !== undefined ? { order } : {}),
    });
    while (map.size > OBSERVATIONS_PER_TOOL_CAP) {
      let evictKey: string | undefined;
      let evictTier = -1;
      for (const [k, v] of map) {
        const t = originTier(v.origin);
        if (t > evictTier) {
          evictTier = t;
          evictKey = k;
          if (evictTier === 2) break;
        }
      }
      if (evictKey === undefined) break;
      map.delete(evictKey);
    }
  }

  /**
   * Records validated, non-benign denied hosts from one failing call's signals, capped at
   * `OBSERVATIONS_PER_CALL_CAP` in attempt order so one steered call cannot fill the editor's slots (F5).
   */
  #recordRawHosts(
    tool: string,
    signals: RunSignals | undefined,
    benign: ReadonlySet<string>,
    origin?: CallOrigin,
    sessionId?: string,
  ): void {
    const denied = signals?.deniedHosts;
    if (!denied || denied.length === 0) return;
    const at = this.#now().toISOString();
    let count = 0;
    for (const raw of denied) {
      if (count >= OBSERVATIONS_PER_CALL_CAP) break;
      const h = validObservedHost(raw);
      if (h === undefined) continue;
      if (benign.has(this.#hk(`host:${h}`))) continue;
      this.#recordObservation(tool, "host", h, at, origin, sessionId, count);
      count++;
    }
  }

  /** Records validated observations carried by `blocks` (capped at `OBSERVATIONS_PER_CALL_CAP`, attempt order). */
  #recordBlockObservations(
    tool: string,
    blocks: readonly Block[],
    at = this.#now().toISOString(),
    origin?: CallOrigin,
    sessionId?: string,
  ): void {
    let count = 0;
    for (const b of blocks) {
      if (!b.observed) continue;
      if (count >= OBSERVATIONS_PER_CALL_CAP) break;
      this.#recordObservation(tool, b.observed.kind, b.observed.value, at, origin, sessionId, count);
      count++;
    }
  }

  /**
   * Looks up `actor` in `sessions` for legacy `tool.call` rows lacking call-time `refs.origin`.
   * NEVER caches a clean owner answer (`outside_content` can flip 0 -> 1 under `whenMarked: keep`, V1) or
   * a missing row; caches only monotonic non-clean answers (group/coding/job or `outside: true`).
   */
  #lookupSessionOrigin(actor: string): CallOrigin | undefined {
    if (!actor || actor === "fushid" || actor === "tool.check" || actor === "tool.rerun") return undefined;
    const cached = this.#sessionOrigins.get(actor);
    if (cached !== undefined) return cached;
    let origin: CallOrigin | undefined;
    try {
      const r = this.#o.db
        .prepare("SELECT profile, job_id, outside_content FROM sessions WHERE session_id = ?")
        .get(actor) as
        | { profile: "owner" | "group" | "coding"; job_id: string | null; outside_content: number }
        | undefined;
      if (r) {
        origin = {
          kind: r.job_id !== null ? "job" : r.profile,
          outside: r.outside_content === 1,
        };
      }
    } catch {}
    if (origin !== undefined && !isCleanOwnerOrigin(origin)) {
      if (this.#sessionOrigins.size >= SESSION_ORIGIN_CACHE_CAP) {
        const oldest = this.#sessionOrigins.keys().next().value;
        if (oldest !== undefined) this.#sessionOrigins.delete(oldest);
      }
      this.#sessionOrigins.set(actor, origin);
    }
    return origin;
  }

  #ingestAuditRows(
    rows: ReadonlyArray<{ audit_id: number; at: string; actor: string; refs: string | null }>,
  ): void {
    // Process oldest-to-newest so newest entries sit at the tail of each tool's bounded list.
    const sorted = [...rows].sort((a, b) => a.audit_id - b.audit_id);
    for (const r of sorted) {
      if (r.audit_id > this.#auditMaxId) this.#auditMaxId = r.audit_id;
      if (!r.refs) continue;
      let parsed: { tool?: unknown; deniedHosts?: unknown; origin?: unknown };
      try {
        parsed = JSON.parse(r.refs) as { tool?: unknown; deniedHosts?: unknown; origin?: unknown };
      } catch {
        continue;
      }
      if (typeof parsed.tool !== "string" || !TOOL_NAME.test(parsed.tool)) continue;
      if (!Array.isArray(parsed.deniedHosts) || parsed.deniedHosts.length === 0) continue;
      const tool = parsed.tool;
      const clearedId = this.#clearedAuditId.get(tool) ?? 0;
      if (r.audit_id <= clearedId) continue;
      const sessionId =
        r.actor && r.actor !== "fushid" && r.actor !== "tool.check" && r.actor !== "tool.rerun"
          ? r.actor
          : undefined;
      // Prefer the call-time origin recorded in `refs.origin` (V1); fall back to live `sessions` lookup only
      // for pre-upgrade rows that didn't stamp `origin`.
      const origin =
        parseAuditOrigin(parsed.origin) ?? (sessionId ? this.#lookupSessionOrigin(sessionId) : undefined);
      let list = this.#auditCache.get(tool);
      if (!list) {
        list = [];
        this.#auditCache.set(tool, list);
      }
      let count = 0;
      for (const raw of parsed.deniedHosts) {
        if (count >= OBSERVATIONS_PER_CALL_CAP) break;
        if (typeof raw !== "string") continue;
        const h = validObservedHost(raw);
        if (h === undefined) continue;
        list.push({
          auditId: r.audit_id,
          obs: {
            tool,
            kind: "host",
            value: h,
            at: r.at,
            ...(origin ? { origin } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            order: count,
          },
        });
        count++;
      }
      if (list.length > OBSERVATIONS_PER_TOOL_CAP * OBSERVATIONS_PER_CALL_CAP) {
        list.splice(0, list.length - OBSERVATIONS_PER_TOOL_CAP * OBSERVATIONS_PER_CALL_CAP);
      }
    }
  }

  /**
   * Keeps `#auditCache` up to date across all tools (never per tool or per block, F7).
   * Initial seed reads at most `AUDIT_SEED_LIMIT` recent `tool.call` entries using the `(kind, at)` index;
   * subsequent reads page through `audit_id > #auditMaxId` in `AUDIT_INCREMENTAL_LIMIT`-row batches until
   * caught up (V5), advancing `#auditMaxId` to `MAX(audit_id)` only once no unread matching rows remain.
   */
  #syncAuditCache(cutoffIso: string): void {
    try {
      if (!this.#auditSeeded) {
        this.#auditSeeded = true;
        const maxRow = this.#o.db.prepare("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit").get() as
          | { m?: number }
          | undefined;
        const rows = this.#o.db
          .prepare(
            `SELECT audit_id, at, actor, refs
             FROM (
               SELECT audit_id, at, actor, refs, decision
               FROM audit
               WHERE kind = 'tool.call' AND at >= ?
               ORDER BY at DESC
               LIMIT ?
             )
             WHERE decision IN ('failed', 'timedOut')`,
          )
          .all(cutoffIso, AUDIT_SEED_LIMIT) as Array<{
          audit_id: number;
          at: string;
          actor: string;
          refs: string | null;
        }>;
        this.#ingestAuditRows(rows);
        const top = Number(maxRow?.m ?? 0);
        if (top > this.#auditMaxId) this.#auditMaxId = top;
        return;
      }
      const stmt = this.#o.db.prepare(
        `SELECT audit_id, at, actor, refs
         FROM audit
         WHERE audit_id > ? AND kind = 'tool.call' AND decision IN ('failed', 'timedOut') AND at >= ?
         ORDER BY audit_id ASC
         LIMIT ?`,
      );
      for (let page = 0; page < AUDIT_INCREMENTAL_MAX_PAGES; page++) {
        const rows = stmt.all(this.#auditMaxId, cutoffIso, AUDIT_INCREMENTAL_LIMIT) as Array<{
          audit_id: number;
          at: string;
          actor: string;
          refs: string | null;
        }>;
        if (rows.length > 0) this.#ingestAuditRows(rows);
        if (rows.length < AUDIT_INCREMENTAL_LIMIT) {
          const maxRow = this.#o.db.prepare("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit").get() as
            | { m?: number }
            | undefined;
          const top = Number(maxRow?.m ?? 0);
          if (top > this.#auditMaxId) this.#auditMaxId = top;
          break;
        }
      }
    } catch {
      // Corrupt or unavailable audit row: skip without failing.
    }
  }

  /** Cached failed `tool.call` host observations for `tool` (newest first, age/benign/clear filtered). */
  #auditHostObservations(
    tool: string,
    benign: ReadonlySet<string>,
    cutoffMs: number,
    sync = true,
  ): BlockedObservation[] {
    if (sync) this.#syncAuditCache(new Date(cutoffMs).toISOString());
    const entries = this.#auditCache.get(tool);
    if (!entries || entries.length === 0) return [];
    const clearedId = this.#clearedAuditId.get(tool) ?? 0;
    const clearedAt = this.#clearedAt.get(tool) ?? -Infinity;
    const out: BlockedObservation[] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const item = entries[i] as { auditId: number; obs: BlockedObservation };
      if (item.auditId <= clearedId) continue;
      const ms = Date.parse(item.obs.at);
      if (!Number.isFinite(ms) || ms < cutoffMs || ms < clearedAt) continue;
      if (benign.has(this.#hk(`host:${item.obs.value}`))) continue;
      out.push(item.obs);
    }
    return out;
  }

  /**
   * Resolves a stored hashed `host`/`write` block to a validated observed value visible to `viewer`, gathering
   * ALL fresh copies across `#seen`, `#observations` and `#auditCache` so visibility follows the LEAST-trusted
   * copy whenever two sources disagree (V1).
   */
  #matchObservedBlock(
    tool: string,
    kind: "host" | "write",
    hashedKey: string,
    viewer: SessionViewer,
    seen: Sighting | undefined,
    syncAudit: boolean,
  ): { kind: "host" | "write"; value: string } | undefined {
    const nowMs = this.#now().getTime();
    const cutoff = nowMs - OBSERVATION_MAX_AGE_MS;
    const clearedAt = this.#clearedAt.get(tool) ?? -Infinity;
    const matches: Array<{ value: string; origin?: CallOrigin; sessionId?: string }> = [];

    if (seen?.block.observed && seen.block.observed.kind === kind) {
      const seenMs = Date.parse(seen.at);
      if (Number.isFinite(seenMs) && seenMs >= cutoff && seenMs >= clearedAt) {
        matches.push({
          value: seen.block.observed.value,
          ...(seen.origin ? { origin: seen.origin } : {}),
          ...(seen.sessionId !== undefined ? { sessionId: seen.sessionId } : {}),
        });
      }
    }

    const mem = this.#observations.get(tool);
    if (mem) {
      for (const e of [...mem.values()].reverse()) {
        if (e.kind !== kind) continue;
        const ms = Date.parse(e.at);
        if (!Number.isFinite(ms) || ms < cutoff || ms < clearedAt) continue;
        const keyStr = kind === "host" ? `host:${e.value}` : `write:${tilde(e.value, this.#o.homes.home)}`;
        if (this.#hk(keyStr) !== hashedKey) continue;
        matches.push({
          value: e.value,
          ...(e.origin ? { origin: e.origin } : {}),
          ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
        });
      }
    }

    if (kind === "host") {
      const benign = this.#benign(tool);
      for (const e of this.#auditHostObservations(tool, benign, cutoff, syncAudit)) {
        if (this.#hk(`host:${e.value}`) !== hashedKey) continue;
        matches.push({
          value: e.value,
          ...(e.origin ? { origin: e.origin } : {}),
          ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
        });
      }
    }

    const first = matches[0];
    if (!first || !observationsVisibleTo(matches, viewer)) return undefined;
    return { kind, value: first.value };
  }

  /**
   * Enriches a stored `setup` row with FUSHI's validated observed host names and writable folders visible to
   * `viewer` (`diagnose`, `lines`, `#served`, or terminal `doctor`). Observations produced by another chat
   * (unless both caller and producer are clean owner chats, or `viewer.all` for terminal `doctor`) are
   * withheld so FUSHI keeps its fixed words (F1). Never mutates `tool_health` or the audit log.
   */
  #sessionRow(tool: string, row: ToolHealthRow, viewer?: SessionViewer, syncAudit = true): ToolHealthRow {
    if (row.state !== "setup" || !viewer) return row;
    const r = row.reason as HealthReason | undefined;
    if (!r || r.blocks.length === 0) return row;
    const sights = this.#seen.get(tool);
    let changed = false;
    let needsSync = syncAudit;
    const blocks = r.blocks.map((b) => {
      if (b.kind !== "host" && b.kind !== "write") return b;
      const obs = this.#matchObservedBlock(tool, b.kind, b.key, viewer, sights?.get(b.key), needsSync);
      if (b.kind === "host") needsSync = false;
      if (!obs) return b;
      if (obs.kind === "host") {
        const h = validObservedHost(obs.value);
        if (h === undefined) return b;
        changed = true;
        return { ...b, what: `the host ${h}`, meant: `reach ${h}`, fix: `hosts: [${h}]` };
      }
      const abs = validObservedPath(obs.value, this.#homes());
      if (abs === undefined) return b;
      const named = tilde(abs, this.#o.homes.home);
      changed = true;
      return {
        ...b,
        what: `writing in \`${named}\``,
        meant: `write in ${named}`,
        fix: `writable: [${named}]`,
      };
    });
    return changed ? { ...row, reason: { ...r, blocks } } : row;
  }

  /**
   * All validated, non-expired (last 7 days), non-benign, undeclared observations recorded for `pack`'s
   * loaded tools (no 10-entry truncation): used by the card guard to attribute provenance even for entries
   * past the editor's 10-entry slice (F3).
   */
  allObservationsForPack(pack: string): BlockedObservation[] {
    const tools = this.#o
      .tools()
      .filter((t) => this.#o.packOf(t.name)?.name === pack)
      .slice(0, 200);
    const now = this.#now();
    const cutoffMs = now.getTime() - OBSERVATION_MAX_AGE_MS;
    this.#syncAuditCache(new Date(cutoffMs).toISOString());
    const raw: BlockedObservation[] = [];
    const home = this.#o.homes.home;
    for (const spec of tools) {
      const benign = this.#benign(spec.name);
      const clearedAt = this.#clearedAt.get(spec.name) ?? -Infinity;
      const declaredWritable = new Set(
        (spec.writable ?? []).map((w) => (w.startsWith("~/") ? resolve(home, w.slice(2)) : resolve(w))),
      );
      const keep = (e: BlockedObservation): boolean => {
        const ms = Date.parse(e.at);
        if (!Number.isFinite(ms) || ms < cutoffMs || ms < clearedAt) return false;
        if (e.kind === "host") {
          if (benign.has(this.#hk(`host:${e.value}`))) return false;
          if (matchesAny(e.value, spec.hosts)) return false;
          return true;
        }
        const named = tilde(e.value, home);
        if (benign.has(this.#hk(`write:${named}`))) return false;
        if (declaredWritable.has(e.value)) return false;
        return true;
      };
      for (const e of this.#observations.get(spec.name)?.values() ?? []) {
        if (keep(e)) raw.push(e);
      }
      for (const e of this.#auditHostObservations(spec.name, benign, cutoffMs, false)) {
        if (keep(e)) raw.push(e);
      }
    }
    return dedupeObservations(raw, now, this.#homes());
  }

  /**
   * FUSHI's own recent observations for `pack`'s loaded tools, for the pack editor (owner decision
   * 2026-12-21): each tool's health state, plus at most `OBSERVATION_MAX_ENTRIES` validated blocked hosts and
   * writable folders recorded in failing runs in the last 7 days (clean owner calls first, newest first,
   * call attempt order, capped per tool, excluding benign entries and entries already declared by the loaded
   * tool). No tool output, no call arguments.
   */
  observationsForPack(pack: string): PackObservations {
    const tools = this.#o
      .tools()
      .filter((t) => this.#o.packOf(t.name)?.name === pack)
      .slice(0, 200);
    const now = this.#now();
    const snapshots: ToolHealthSnapshot[] = tools.map((spec) => ({
      tool: spec.name,
      state: this.#row(spec.name).state,
    }));
    const all = this.allObservationsForPack(pack);
    return { tools: snapshots, blocked: filterObservations(all, now, this.#homes()) };
  }

  /**
   * After a session's call: a run that worked is a working tool; a failure is looked at (a diagnosis on the
   * first in this state), and when FUSHI's own signals point at its setup, the session gets FUSHI's words in
   * place of the tool's. Never throws: on any error the result goes back as it was.
   */
  async afterCall(
    spec: ToolSpec,
    _args: unknown,
    result: ToolResult,
    signals: RunSignals | undefined,
    ctx: CallContext,
    captured?: readonly Denial[],
  ): Promise<ToolResult> {
    try {
      return await this.#afterCall(spec, result, signals, ctx, captured);
    } catch (err) {
      this.#o.log?.(`tool health: ${spec.name}: ${(err as Error).message}`);
      return result;
    }
  }

  async #afterCall(
    spec: ToolSpec,
    result: ToolResult,
    signals: RunSignals | undefined,
    ctx: CallContext,
    captured: readonly Denial[] | undefined,
  ): Promise<ToolResult> {
    if (signals?.stopped || result.outcome === "refused") return result;
    // The call's own sandbox lines, when it was watched (`watchCall`): FUSHI's blocks, never the targets' text.
    const watched = (captured ?? []).map((l) => blockOf(l, this.#homes()));
    if (result.outcome === "ok") {
      // What a working call met in passing is no cause later.
      this.#worked(spec, "call", merge(signalBlocks(signals), watched));
      return result;
    }
    // A tool judged from its calls: whether this failure was watched decides what FUSHI may say of it later.
    if (!spec.check && !rerunnable(spec) && this.#watching())
      this.#callsOf(spec.name).failed = { watched: captured !== undefined, at: this.#now().toISOString() };
    const repos = ctx.repos ?? { repos: [] };
    if (signals?.built)
      this.#lastFailed.set(lastKey(ctx.sessionId, spec.name), {
        built: signals.built,
        // The manifest it ran under: a re-run needs that same manifest loaded (its grants, no more).
        key: specKey(spec),
        repos,
        at: this.#now().getTime(),
        ...(ctx.origin ? { origin: ctx.origin } : {}),
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      });
    if (captured !== undefined) return this.#watchedFailure(spec, result, signals, ctx, watched);
    const benign = this.#benign(spec.name);
    const evidence = signalBlocks(signals).filter((b) => !this.#isBenign(benign, b));
    const row = this.#row(spec.name);
    // Already out of service: FUSHI's words again, from what it recorded. A recorded block this call met
    // again (a refused host is seen on every call) is the newest sight of it, for `/fushi fix`.
    if (row.state === "setup" || row.state === "failing") {
      if (this.#current(spec)) this.#recordRawHosts(spec.name, signals, benign, ctx.origin, ctx.sessionId);
      this.#seeAgain(spec.name, evidence, ctx.origin, ctx.sessionId);
      return this.#served(spec, result, row, ctx);
    }

    // A diagnosis of this tool already running (calls failing at once): its verdict is this call's too.
    const running = this.#running.get(specKey(spec));
    if (running) {
      await running;
      const after = this.#row(spec.name);
      if (after.state === "setup" || after.state === "failing") {
        if (this.#current(spec)) this.#recordRawHosts(spec.name, signals, benign, ctx.origin, ctx.sessionId);
        return this.#served(spec, result, after, ctx);
      }
    }
    let d: Diagnosis | undefined;
    if (!running && this.#mayDiagnose(spec, "auto"))
      d = await this.#diagnoseOnce(spec, signals?.built, ctx.signal, repos);
    // The pack changed meanwhile: this run's manifest isn't the loaded one, so no verdict on it.
    if (!this.#current(spec)) return result;
    const verdict = this.#verdict(spec, evidence, d);
    if (verdict === "worked") return result;
    this.#recordRawHosts(spec.name, signals, benign, ctx.origin, ctx.sessionId);
    if (verdict === undefined) return result;
    // A block only this call's own signals showed (a refused host) was seen on the call, not on the
    // diagnosis's run: `/fushi fix`'s card must not pin a host the call chose on the tool's fixed check.
    const next = this.#enter(
      spec,
      verdict.state,
      verdict.reason,
      verdict.source,
      ctx.origin,
      verdict.freeOnly,
      ctx.sessionId,
    );
    return this.#served(spec, result, next, ctx);
  }

  /**
   * A watched call's failure (a tool FUSHI can't otherwise diagnose): judged on the call itself, no re-run.
   * A block in this one failing call is "likely"; it is certain once an earlier failing call (or run) of the
   * tool met the same block. Nothing seen: the result as it was, or FUSHI's words while out of service.
   */
  #watchedFailure(
    spec: ToolSpec,
    result: ToolResult,
    signals: RunSignals | undefined,
    ctx: CallContext,
    watched: readonly Block[],
  ): ToolResult {
    // A call that started before a pack reload isn't judged against the manifest that replaced its own.
    if (!this.#current(spec)) return result;
    const benign = this.#benign(spec.name);
    const pointsToSandbox = stderrPointsToSandbox(runStderr(result, signals));
    const sandbox = watched.filter((b) => VERDICT_KINDS.has(b.kind) && !this.#isBenign(benign, b));
    const free = signalBlocks(signals).filter((b) => VERDICT_KINDS.has(b.kind) && !this.#isBenign(benign, b));
    this.#recordRawHosts(spec.name, signals, benign, ctx.origin, ctx.sessionId);
    if (pointsToSandbox)
      this.#recordBlockObservations(spec.name, sandbox, this.#now().toISOString(), ctx.origin, ctx.sessionId);
    const blocks = pointsToSandbox ? merge(sandbox, free) : free;
    const row = this.#row(spec.name);
    const out = row.state === "setup" || row.state === "failing";
    if (!pointsToSandbox && blocks.length === 0 && sandbox.length > 0) {
      // Incidental Seatbelt denies on a call whose stderr states a non-permission cause: audit as the
      // call's own error, with no health change and no owner notice.
      this.#o.audit.write({
        actor: "fushid",
        kind: "tool.diagnosis",
        decision: "own_error",
        reason: "call's own error",
        refs: {
          tool: spec.name,
          via: "call",
          runs: 1,
          watched: true,
          // Kinds only: no path or host the tool chose is audited.
          blocks: watched.map((b) => b.kind),
          verdict: "own_error",
        },
      });
    }
    if (blocks.length === 0) return out ? this.#served(spec, result, row, ctx) : result;
    const before = new Set(this.#recorded(spec.name).map((b) => b.key));
    const certain = blocks.every((b) => b.sure === true || before.has(this.#hk(b.key)));
    const next = this.#enter(
      spec,
      "setup",
      { blocks, certainty: certain ? "blocked" : "likely", via: "call" },
      "call",
      ctx.origin,
      undefined,
      ctx.sessionId,
    );
    return this.#served(spec, result, next, ctx);
  }

  /**
   * A stream of its own around one call of a tool FUSHI can't otherwise diagnose (no `check`, not safe to run
   * again), when `captureCalls` is on: attached before the call starts, or undefined (the call runs without
   * one, never held up longer than `CALL_ATTACH_MS`; counted for doctor). The caller tells it each try's
   * nonce (`tagged`), takes the lines with `finish` and always calls `close`, which stops the stream.
   */
  async watchCall(spec: ToolSpec, signal: AbortSignal): Promise<CallWatch | undefined> {
    if (spec.check || rerunnable(spec) || this.#closed || this.#o.stopped()) return undefined;
    if (!this.#watching()) return undefined;
    let opened: DenialStream | { unavailable: string };
    try {
      opened = await this.#o.openStream(
        AbortSignal.any([signal, this.#abort.signal]),
        this.#o.callAttachMs ?? CALL_ATTACH_MS,
      );
    } catch (err) {
      opened = { unavailable: (err as Error).message };
    }
    if ("unavailable" in opened) {
      const at = this.#now().toISOString();
      this.#capture.missed++;
      this.#capture.lastMiss = { at, why: opened.unavailable.slice(0, 200) };
      const c = this.#callsOf(spec.name);
      c.missed++;
      c.miss = { at, why: missWords(opened.unavailable) };
      this.#o.log?.(`tool health: ${spec.name}: ran without its log reader (${opened.unavailable})`);
      return undefined;
    }
    this.#capture.watched++;
    this.#callsOf(spec.name).watched++;
    const stream = opened;
    const nonces: string[] = [];
    return {
      tagged: (n) => {
        nonces.push(n);
        stream.expect(n);
      },
      finish: async (outcome) => {
        // A failure's lines are waited for; a working call's are taken as they are (no added wait).
        if (outcome !== "ok") await (this.#o.sleep ?? pause)(LINES_GRACE_MS);
        return nonces.flatMap((n) => stream.take(n));
      },
      close: () => stream.close(),
    };
  }

  #callsOf(tool: string): ToolCalls {
    let c = this.#calls.get(tool);
    if (!c) {
      c = { watched: 0, missed: 0 };
      this.#calls.set(tool, c);
    }
    return c;
  }

  /** Whether calls of a tool FUSHI can't otherwise diagnose are watched now (`captureCalls`). */
  #watching(): boolean {
    try {
      return this.#o.captureCalls?.() === true;
    } catch {
      return false;
    }
  }

  /** Calls watched and missed since start, for `daemon.status` and doctor. */
  captureReport(): { watched: number; missed: number; lastMiss?: { at: string; why: string } } {
    const { watched, missed, lastMiss } = this.#capture;
    return { watched, missed, ...(lastMiss ? { lastMiss: { ...lastMiss } } : {}) };
  }

  /** What the run(s) say, or undefined when nothing points at FUSHI's setup. */
  #verdict(
    spec: ToolSpec,
    evidence: readonly Block[],
    d: Diagnosis | undefined,
  ):
    | "worked"
    | {
        state: "setup" | "failing";
        reason: HealthReason;
        source: "call" | "check" | "diagnosis";
        /** Keys of the blocks only `evidence` showed, not the diagnosis's runs (a call's refused host). */
        freeOnly?: ReadonlySet<string>;
      }
    | undefined {
    const benign = this.#benign(spec.name);
    const free = evidence.filter((b) => VERDICT_KINDS.has(b.kind));
    if (d && d.outcome === "ok") {
      // The re-run worked: what it met in passing is no cause. Only a re-run of the same call clears the call's
      // own lossless signals (a refused host, a program that didn't start): a check proves nothing about them.
      this.#learnBenign(spec.name, d.benign);
      this.#worked(spec, d.via === "check" ? "check" : "diagnosis", []);
      if (d.via === "rerun" || free.length === 0) return "worked";
    }
    const seen = d?.ownError
      ? []
      : (d?.blocks ?? []).filter((b) => VERDICT_KINDS.has(b.kind) && !this.#isBenign(benign, b));
    // Certain only when every block named was seen in two failing runs (the call's own signal or an earlier
    // diagnosis, then this one), or is a program that never started; else likely.
    if (d && d.outcome !== undefined && d.outcome !== "ok" && seen.length > 0) {
      const before = new Set([
        ...free.map((b) => this.#hk(b.key)),
        ...this.#recorded(spec.name).map((b) => b.key),
      ]);
      const blocks = merge(seen, free).filter((b) => VERDICT_KINDS.has(b.kind));
      const certain = blocks.every(
        (b) => b.sure === true || (before.has(this.#hk(b.key)) && seen.some((x) => x.key === b.key)),
      );
      return {
        state: "setup",
        reason: { blocks, certainty: certain ? "blocked" : "likely", via: d.via },
        source: "diagnosis",
        freeOnly: new Set(free.filter((b) => !seen.some((x) => x.key === b.key)).map((b) => b.key)),
      };
    }
    if (free.length > 0)
      return {
        state: "setup",
        reason: {
          blocks: free,
          certainty: free.every((b) => b.sure === true) ? "blocked" : "likely",
          via: "call",
        },
        source: "call",
      };
    // The check failed too, with no block FUSHI could see: out of service, cause unknown.
    if (d && d.via === "check" && d.outcome !== undefined && d.outcome !== "ok")
      return { state: "failing", reason: { blocks: [], certainty: "likely", via: "check" }, source: "check" };
    return undefined;
  }

  /** The blocks recorded for the tool's current problem (an earlier run's). */
  #recorded(tool: string): Block[] {
    const r = this.#row(tool).reason as HealthReason | undefined;
    return Array.isArray(r?.blocks) ? r.blocks : [];
  }

  /** Whether a diagnosis may start now: by its trigger's rate limit, the kill switch, and how it would run. */
  #mayDiagnose(spec: ToolSpec, by: "auto" | "asked"): boolean {
    if (this.#o.stopped() || this.#closed) return false;
    if (!spec.check && !rerunnable(spec)) return false;
    const now = this.#now().getTime();
    if (by === "auto") {
      const state = this.#row(spec.name).state;
      if (this.#diagnosedIn.get(spec.name) === state) return false;
      if (now - (this.#autoAt.get(spec.name) ?? -Infinity) < AUTO_EVERY_MS) return false;
      this.#autoAt.set(spec.name, now);
      this.#diagnosedIn.set(spec.name, state);
    } else {
      if (now - (this.#askedAt.get(spec.name) ?? -Infinity) < ASKED_EVERY_MS) return false;
      this.#askedAt.set(spec.name, now);
    }
    return true;
  }

  /** One diagnosis of a tool's manifest at a time: a second caller waits for the first's. */
  #diagnoseOnce(
    spec: ToolSpec,
    built: BuiltCall | undefined,
    signal: AbortSignal,
    repos: RepoSet = { repos: [] },
  ): Promise<Diagnosis | undefined> {
    const key = specKey(spec);
    const running = this.#running.get(key);
    if (running) return running;
    const p = this.#diagnose(spec, built, signal, repos).finally(() => this.#running.delete(key));
    this.#running.set(key, p);
    return p;
  }

  /** Whether `spec` is still the loaded manifest of its tool (a pack reload replaces it). */
  #current(spec: ToolSpec): boolean {
    const now = this.#o.tools().find((t) => t.name === spec.name);
    return now !== undefined && specKey(now) === specKey(spec);
  }

  /**
   * Re-runs the tool under watch: its check, or the same call exactly as it ran (`built`) when the tool is
   * re-runnable. One deadline covers it all (`DIAGNOSIS_MS`: the stream's start and every run, so a session's
   * call waits no longer). A run that failed with no block seen runs once more (the sandbox's lines are lossy),
   * never again, and never after a timeout or the deadline: those give no verdict.
   */
  async #diagnose(
    spec: ToolSpec,
    built: BuiltCall | undefined,
    signal: AbortSignal,
    repos: RepoSet,
  ): Promise<Diagnosis | undefined> {
    const check = checkSpec(spec);
    const how =
      check !== undefined
        ? { via: "check" as const, spec: check }
        : rerunnable(spec) && built !== undefined && built.tool === spec.name
          ? { via: "rerun" as const, spec }
          : undefined;
    if (!how) return undefined;
    const budget = this.#o.diagnosisMs ?? DIAGNOSIS_MS;
    const ends = Date.now() + budget;
    const left = () => ends - Date.now();
    const both = AbortSignal.any([signal, this.#abort.signal, AbortSignal.timeout(budget)]);
    const opened = await this.#o.openStream(both, Math.max(1, Math.min(ATTACH_TIMEOUT_MS, left())));
    const stream = "unavailable" in opened ? undefined : opened;
    if (!stream)
      this.#o.log?.(
        `tool health: ${spec.name}: diagnosed without the sandbox's lines (${(opened as { unavailable: string }).unavailable})`,
      );
    const d: Diagnosis = { via: how.via, blocks: [], benign: [], watched: stream !== undefined, runs: 0 };
    try {
      for (let i = 0; i < 2 && !both.aborted && !this.#o.stopped(); i++) {
        // Never a run of a manifest a reload replaced: what it declared may no longer be approved.
        if (!this.#current(spec)) {
          d.stale = true;
          break;
        }
        const time = left();
        // Too little left for a run to tell anything.
        if (time < 250) break;
        let s: RunSignals | undefined;
        const r = await this.#o.run(
          how.via === "check" ? { ...how.spec, timeoutMs: Math.min(how.spec.timeoutMs, time) } : how.spec,
          {},
          {
            kind: how.via === "check" ? "tool.check" : "tool.rerun",
            signal: both,
            signals: (x) => {
              s = x;
            },
            // A check reads no repo; a re-run reads only what its call could.
            repos: how.via === "check" ? { repos: [] } : repos,
            tagged: (n) => stream?.expect(n),
            // The same call: exactly its argv as it ran, within what's left of the deadline.
            ...(how.via === "rerun" && built
              ? { built: { ...built, timeoutMs: Math.min(built.timeoutMs, time) } }
              : {}),
          },
        );
        d.runs++;
        if (s?.stopped || r.outcome === "refused" || both.aborted) {
          if (r.outcome === "refused") d.outcome = "refused";
          else delete d.outcome;
          break;
        }
        // A timeout says nothing about the sandbox: no verdict, no retry.
        if (r.outcome === "timedOut") {
          delete d.outcome;
          break;
        }
        await (this.#o.sleep ?? pause)(LINES_GRACE_MS);
        const lines = stream ? (s?.nonces ?? []).flatMap((n) => stream.take(n)) : [];
        const sandboxBlocks = lines.map((l) => blockOf(l, this.#homes()));
        const freeBlocks = signalBlocks(s);
        const blocks = merge(sandboxBlocks, freeBlocks);
        d.outcome = r.outcome;
        if (r.outcome === "ok") {
          d.benign = merge(d.benign, blocks);
          break;
        }
        // Only attribute Seatbelt denies when stderr itself points at a permission/sandbox failure or gives
        // no explanation at all (owner decision 2026-12-17). Lossless call signals (proxy-refused undeclared
        // hosts, exit-71 wrapper exec refusal) still count on their own.
        if (!stderrPointsToSandbox(runStderr(r, s))) {
          const benign = this.#benign(spec.name);
          const freeVerdict = freeBlocks.filter(
            (b) => VERDICT_KINDS.has(b.kind) && !this.#isBenign(benign, b),
          );
          if (freeVerdict.length > 0) {
            d.blocks = merge(d.blocks, freeBlocks);
          } else {
            d.blocks = merge(d.blocks, blocks);
            d.ownError = true;
          }
          break;
        }
        d.blocks = merge(d.blocks, blocks);
        // Lines came, or none could: no second run.
        if (!stream || blocks.some((b) => VERDICT_KINDS.has(b.kind))) break;
      }
    } finally {
      stream?.close();
    }
    this.#o.audit.write({
      actor: "fushid",
      kind: "tool.diagnosis",
      decision: d.stale ? "stale" : d.ownError ? "own_error" : (d.outcome ?? "not_run"),
      ...(d.ownError ? { reason: "call's own error" } : {}),
      refs: {
        tool: spec.name,
        via: d.via,
        runs: d.runs,
        watched: d.watched,
        // Kinds only: no path or host the tool chose is audited.
        blocks: d.blocks.map((b) => b.kind),
        ...(d.benign.length > 0 ? { benign: d.benign.map((b) => b.kind) } : {}),
        ...(d.ownError ? { verdict: "own_error" } : {}),
      },
    });
    return d.outcome === "refused" || d.stale || !this.#current(spec) ? undefined : d;
  }

  /** A run that worked: the tool is working; one that was out of service is back, and the owner hears it. */
  #worked(spec: ToolSpec, via: "call" | "check" | "diagnosis", seen: readonly Block[]): void {
    // Any good run: the next failure may be diagnosed again (within the rate limit), and stale observations go.
    this.#diagnosedIn.delete(spec.name);
    this.#seen.delete(spec.name);
    this.#clearObservations(spec.name);
    const row = this.#row(spec.name);
    const now = this.#now().toISOString();
    const pack = this.#o.packOf(spec.name);
    const changed = row.state !== "working";
    // A good call is written only when something changed or an hour passed: not one write per call.
    const stale = row.lastOkAt === undefined || Date.parse(now) - Date.parse(row.lastOkAt) > 3_600_000;
    const moved = row.fushiVersion !== this.#o.version || row.packHash !== pack?.hash;
    const learned = seen.some((b) => VERDICT_KINDS.has(b.kind) && !row.benign.includes(this.#hk(b.key)));
    if (!changed && !stale && !moved && !learned) return;
    const keys = new Set(row.benign);
    for (const b of seen) if (VERDICT_KINDS.has(b.kind)) keys.add(this.#hk(b.key));
    putToolHealth(this.#o.db, {
      ...row,
      ...(pack ? { pack: pack.name, ...(pack.hash ? { packHash: pack.hash } : {}) } : {}),
      ...(this.#o.version ? { fushiVersion: this.#o.version } : {}),
      state: "working",
      source: via,
      since: changed ? now : row.since,
      ...(via !== "call" ? { checkedAt: now } : {}),
      lastOkAt: now,
      ...(this.#o.version ? { lastOkVersion: this.#o.version } : {}),
      benign: capBenign([...keys]),
      reason: undefined,
    });
    if (!changed) return;
    this.#o.audit.write({
      actor: "fushid",
      kind: "tool.health",
      decision: "working",
      refs: { tool: spec.name, via, ...(pack ? { pack: pack.name } : {}) },
    });
    const slot = `tool-health:${spec.name}`;
    if (row.state === "setup" || row.state === "failing") {
      if (this.#o.notices.claim(slot, "working"))
        this.#tell(
          spec.name,
          `${spec.name} works again: ${via === "call" ? "a call succeeded" : "its check passed"}.`,
        );
    } else this.#o.notices.clear(slot);
  }

  /**
   * Records a setup problem or failure, and tells the owner once per state and problem (its blocks, so its
   * fixes): a later certainty for the same blocks (likely, then blocked by) shows in `show` and doctor only. The row keeps FUSHI's words and hashed keys,
   * never the owner's detail (a path or host the tool chose), which goes only into the notice.
   */
  #enter(
    spec: ToolSpec,
    state: "setup" | "failing",
    reason: HealthReason,
    source: "call" | "check" | "diagnosis",
    origin?: CallOrigin,
    /** Blocks (raw keys) a session's call showed itself, when `reason.via` names a diagnosis's run. */
    fromCall?: ReadonlySet<string>,
    sessionId?: string,
  ): ToolHealthRow {
    const row = this.#row(spec.name);
    const pack = this.#o.packOf(spec.name);
    const now = this.#now().toISOString();
    if (
      row.state === "working" &&
      row.lastOkVersion !== undefined &&
      (row.lastOkVersion !== this.#o.version || (pack?.hash !== undefined && row.packHash !== pack.hash))
    )
      reason.regressed = {
        ...(row.lastOkVersion ? { fromVersion: row.lastOkVersion } : {}),
        ...(this.#o.version ? { toVersion: this.#o.version } : {}),
        ...(pack?.hash !== undefined && row.packHash !== undefined && row.packHash !== pack.hash
          ? { packChanged: true }
          : {}),
      };
    const kept = row.reason as HealthReason | undefined;
    if (row.state === state && kept?.regressed && !reason.regressed) reason.regressed = kept.regressed;
    const next: ToolHealthRow = {
      ...row,
      ...(pack ? { pack: pack.name, ...(pack.hash ? { packHash: pack.hash } : {}) } : {}),
      ...(this.#o.version ? { fushiVersion: this.#o.version } : {}),
      state,
      reason: this.#stored(reason),
      source,
      since: row.state === state ? row.since : now,
      ...(source !== "call" ? { checkedAt: now } : {}),
    };
    putToolHealth(this.#o.db, next);
    this.#diagnosedIn.set(spec.name, state);
    // The sights `/fushi fix` names: this problem's blocks, with the owner's detail, now, each on the run that
    // showed it (a call's refused host on that call, the check's own block on the check).
    const sights = new Map<string, Sighting>();
    for (const b of reason.blocks)
      sights.set(this.#hk(b.key), {
        block: b,
        at: now,
        via: fromCall?.has(b.key) ? "call" : reason.via,
        ...(origin ? { origin } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    this.#seen.set(spec.name, sights);
    this.#recordBlockObservations(spec.name, reason.blocks, now, origin, sessionId);
    this.#o.audit.write({
      actor: "fushid",
      kind: "tool.health",
      decision: state,
      reason: words(spec.name, next),
      refs: {
        tool: spec.name,
        ...(pack ? { pack: pack.name } : {}),
        certainty: reason.certainty,
        via: reason.via,
        // Kinds only: no path or host the tool chose is audited.
        blocks: reason.blocks.map((b) => b.kind),
        ...(reason.regressed ? { regressed: reason.regressed } : {}),
      },
    });
    // A new notice for a new state or a different problem (its blocks, so its fixes), never for the wording
    // alone (likely, then blocked by).
    const problem = reason.blocks
      .map((b) => this.#hk(b.key))
      .sort()
      .join(",");
    if (this.#o.notices.claim(`tool-health:${spec.name}`, `${state}|${problem}`))
      this.#tell(spec.name, ownerText(spec, { ...next, reason }, this.#siblings(spec, reason), pack?.name));
    return next;
  }

  /** Tools that run the same program and lack the same declaration (for the owner's notice and `show`). */
  #siblings(spec: ToolSpec, reason: HealthReason): string[] {
    const fixes = reason.blocks.filter((b) => b.kind === "keychain" || b.kind === "credential");
    if (fixes.length === 0) return [];
    return this.#o
      .tools()
      .filter((t) => t.name !== spec.name && t.command[0] === spec.command[0])
      .filter((t) =>
        fixes.some((b) =>
          b.kind === "keychain"
            ? t.keychain !== true
            : !(t.credentials ?? []).includes((b.fix ?? "").replace(/^credentials: \[|\]$/g, "")),
        ),
      )
      .map((t) => t.name)
      .slice(0, 5);
  }

  /**
   * A failing call of an out-of-service tool met a block its record names again: the newest sight of it, with
   * the owner's detail (a refused host comes with every call, so a restart's loss mends itself).
   */
  #seeAgain(
    tool: string,
    blocks: readonly Block[],
    origin: CallOrigin | undefined,
    sessionId?: string,
  ): void {
    const now = this.#now().toISOString();
    this.#recordBlockObservations(tool, blocks, now, origin, sessionId);
    const recorded = new Set(this.#recorded(tool).map((b) => b.key));
    let sights = this.#seen.get(tool);
    for (const b of blocks) {
      const k = this.#hk(b.key);
      if (!recorded.has(k)) continue;
      sights ??= new Map();
      sights.set(k, {
        block: b,
        at: now,
        via: "call",
        ...(origin ? { origin } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }
    if (sights) this.#seen.set(tool, sights);
  }

  /**
   * The tool in `setup` whose Keychain block `t` may share: the same program, and `t` declares no Keychain
   * (`show`'s "may be the same as", and `/fushi fix`'s unconfirmed card). Only for a tool with no problem of
   * its own recorded.
   */
  #siblingOf(
    t: ToolSpec,
    tools: readonly ToolSpec[],
    rowOf: (tool: string) => ToolHealthRow | undefined,
  ): ToolSpec | undefined {
    if (t.keychain === true) return undefined;
    return tools.find((o) => {
      if (o.name === t.name || o.command[0] !== t.command[0]) return false;
      const r = rowOf(o.name);
      return (
        r?.state === "setup" &&
        ((r.reason as HealthReason | undefined)?.blocks ?? []).some((b) => b.kind === "keychain")
      );
    });
  }

  /**
   * What `/fushi fix <tool>` applies (owner decision 2026-12-11): from fushid's own record of the tool's
   * problem, the declarations its pack can make, each with FUSHI's last sight of its block (the exact host,
   * folder or file, when, on which call); or, in plain words, why there is nothing to apply. A tool with no
   * problem of its own that runs the same program as one kept from the Keychain gets the same fix, marked a
   * sibling (not confirmed). Reads only.
   */
  fixFor(tool: string): FixFinding | FixRefusal {
    return this.#fixFor(tool, this.#o.tools(), (n) => toolHealthRow(this.#o.db, n));
  }

  #fixFor(
    tool: string,
    tools: readonly ToolSpec[],
    rowOf: (tool: string) => ToolHealthRow | undefined,
  ): FixFinding | FixRefusal {
    const spec = tools.find((t) => t.name === tool);
    if (!spec) return { ok: false, why: "unknown-tool", text: `no loaded tool is called ${tool}` };
    const pack = this.#o.packOf(tool)?.name;
    const refuse = (why: FixRefusal["why"], text: string): FixRefusal => ({
      ok: false,
      why,
      text,
      ...(pack ? { pack } : {}),
    });
    if (pack === undefined)
      return refuse("no-fix", `FUSHI can't tell which pack declares ${tool}, so it can't change it`);
    if (BUNDLED_PACKS.has(pack))
      return refuse(
        "bundled",
        `${tool} comes with FUSHI (the bundled pack ${pack}), so its fixes come with an upgrade, not a pack change`,
      );
    const row = rowOf(tool);
    if (!row || row.state === "unknown") {
      const sib = this.#siblingOf(spec, tools, rowOf);
      if (sib) {
        const k = [...(this.#seen.get(sib.name)?.values() ?? [])].find((s) => s.block.kind === "keychain");
        return {
          ok: true,
          tool,
          pack,
          ops: fixOps(tool, [KEYCHAIN_BLOCK]),
          items: [
            {
              fix: KEYCHAIN_BLOCK.fix as string,
              what: KEYCHAIN_BLOCK.what,
              meant: KEYCHAIN_BLOCK.meant as string,
              ...(k ? { seen: k } : {}),
            },
          ],
          certainty: "likely",
          since: rowOf(sib.name)?.since ?? this.#now().toISOString(),
          others: [],
          sibling: { of: sib.name },
        };
      }
      return row
        ? refuse(
            "unchecked",
            `${tool} is not checked yet (its pack or FUSHI changed since its last problem), so FUSHI has no diagnosis to fix it from: its next failure, or \`pack_request diagnose\`, gives one`,
          )
        : refuse(
            "no-record",
            `FUSHI has no health record for ${tool}: nothing has shown it failing in its sandbox (\`fushi doctor\` lists each tool's health)`,
          );
    }
    if (row.state === "working")
      return refuse("working", `${tool} is ${words(tool, row)}: there is nothing to fix`);
    const r = row.reason as HealthReason | undefined;
    if (row.state === "failing" || !r || r.blocks.length === 0)
      return refuse(
        "no-fix",
        `${tool} is out of service, but its sandbox refused it nothing FUSHI could see, so no pack change fixes it (the cause may be a login, the service or the network)`,
      );
    const sights = this.#seen.get(tool);
    const items: FixItem[] = [];
    const others: string[] = [];
    const lost: string[] = [];
    for (const b of r.blocks) {
      const seen = sights?.get(b.key);
      const owner = seen?.block.owner;
      const sure = b.sure === true ? { sure: true } : {};
      if (b.fix !== undefined && b.meant !== undefined)
        items.push({ fix: b.fix, what: b.what, meant: b.meant, ...(seen ? { seen } : {}), ...sure });
      else if (owner?.fix !== undefined && owner.meant !== undefined && seen)
        items.push({ fix: owner.fix, what: owner.what, meant: owner.meant, seen, ...sure });
      // A host, a folder or a file under a credential folder: its fix names what the tool chose, which
      // FUSHI keeps in memory only. Without a sight since this start, FUSHI can't name it.
      else if (!seen && (b.kind === "host" || b.kind === "write" || b.kind === "credential"))
        lost.push(b.what);
      else others.push(owner?.what ?? b.what);
    }
    if (items.length === 0) {
      if (lost.length > 0)
        return refuse(
          "detail-lost",
          `${tool}'s sandbox ${r.certainty === "blocked" ? "keeps" : "likely keeps"} it from ${list(lost)}, but FUSHI keeps which one a tool tried in memory only, and it restarted since: the tool's next blocked call (or a diagnosis) names it again, then send \`/fushi fix ${tool}\` again`,
        );
      return refuse(
        "no-fix",
        `${tool}'s sandbox ${r.certainty === "blocked" ? "keeps" : "likely keeps"} it from ${list(others)}, which no declaration allows, so no pack change fixes it`,
      );
    }
    return {
      ok: true,
      tool,
      pack,
      ops: fixOps(tool, items),
      items,
      certainty: r.certainty,
      since: row.since,
      others: [...others, ...lost],
    };
  }

  /**
   * Plain `/fushi fix`: each loaded tool `/fushi fix` would apply a fix to, and each whose fix FUSHI saw but
   * can't name since its restart (`detail-lost`).
   */
  fixable(): Array<FixFinding | (FixRefusal & { why: "detail-lost"; tool: string })> {
    const out: Array<FixFinding | (FixRefusal & { why: "detail-lost"; tool: string })> = [];
    const tools = this.#o.tools().slice(0, 200);
    const rows = new Map(tools.map((t) => [t.name, toolHealthRow(this.#o.db, t.name)]));
    for (const t of tools) {
      const f = this.#fixFor(t.name, tools, (n) => rows.get(n));
      if (f.ok) out.push(f);
      else if (f.why === "detail-lost") out.push({ ...f, why: "detail-lost", tool: t.name });
    }
    return out;
  }

  #tell(tool: string, text: string): void {
    const now = this.#now().getTime();
    const sent = (this.#sent.get(tool) ?? []).filter((t) => now - t < 86_400_000);
    if (sent.length >= NOTICES_PER_DAY) {
      this.#o.log?.(`tool health: ${tool}: notice not sent (${NOTICES_PER_DAY} today): ${text}`);
      return;
    }
    sent.push(now);
    this.#sent.set(tool, sent);
    this.#o.notify(text);
  }

  /** The result the session gets for an out-of-service tool: FUSHI's words, never the tool's. */
  #served(spec: ToolSpec, result: ToolResult, row: ToolHealthRow, ctx: CallContext): ToolResult {
    const { hint: _hint, note: _note, ...rest } = result;
    const viewer: SessionViewer | undefined = ctx.owner
      ? {
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
          cleanOwner: isCleanOwnerOrigin(ctx.origin),
        }
      : undefined;
    const shown = viewer ? this.#sessionRow(spec.name, row, viewer) : row;
    return { ...rest, outcome: "failed", text: "", reason: sessionText(spec.name, shown, ctx.owner) };
  }

  /**
   * The owner's request (`pack_request diagnose`): a diagnosis now, on the tool's check or its last failed
   * call; FUSHI's answer in its own words. Observations are shown only when visible to `viewer` (same session
   * or clean owner call, F1).
   */
  async diagnose(
    tool: string,
    signal: AbortSignal,
    sessionId?: string,
    viewer?: SessionViewer,
  ): Promise<{ ok: boolean; text: string }> {
    if (this.#o.stopped())
      return { ok: false, text: "FUSHI is stopped: nothing runs until the owner starts it again" };
    const spec = this.#o.tools().find((t) => t.name === tool);
    if (!spec) return { ok: false, text: `no loaded tool is called ${tool}` };
    const effectiveViewer: SessionViewer | undefined =
      viewer ?? (sessionId !== undefined ? { sessionId, cleanOwner: false } : undefined);
    // Only the asking session's own last failed call is re-run, never another chat's.
    const last = this.#lastFailed.get(lastKey(sessionId, tool));
    const fresh = last && this.#now().getTime() - last.at < LAST_FAILED_MS ? last : undefined;
    const args = fresh?.built;
    if (!spec.check) {
      if (!rerunnable(spec)) {
        const shown = this.#sessionRow(tool, this.#row(tool), effectiveViewer);
        // Never run again on its own, but its calls are watched: what they showed is FUSHI's answer.
        if (this.#watching()) return fromCalls(tool, shown, this.#calls.get(tool));
        // Even with captureCalls off, a lossless signal (proxy-refused host, exit-71 start refusal) already
        // recorded a setup problem: answer with FUSHI's recorded verdict naming the blocked host/path.
        if (shown.state === "setup") return { ok: true, text: `${tool}: ${words(tool, shown)}` };
        return {
          ok: false,
          text: `needs the owner's OK: ${tool} declares no check, and FUSHI doesn't run it again on its own (it may change something: it isn't marked idempotent, and it reaches hosts, writes folders or the Keychain). A \`check\` in its pack, or \`toolHealth.captureCalls\` on, lets FUSHI diagnose it.`,
        };
      }
      if (args === undefined)
        return {
          ok: false,
          text: `nothing to re-run: ${tool} declares no check and no call of it failed in this conversation in the last hour`,
        };
      // A re-run gets the loaded manifest's grants and never more than its call had: the same manifest only.
      if (fresh?.key !== specKey(spec))
        return {
          ok: false,
          text: `${tool} changed since that call (its pack was updated): call it again, then ask`,
        };
    }
    const running = this.#running.get(specKey(spec));
    if (!running && !this.#mayDiagnose(spec, "asked"))
      return { ok: false, text: `${tool} was diagnosed less than a minute ago: ask again in a minute` };
    const d = await (running ?? this.#diagnoseOnce(spec, args, signal, fresh?.repos));
    if (!d || !this.#current(spec))
      return {
        ok: false,
        text: `${tool} couldn't be re-run now (stopped, refused before it ran, or its pack changed)`,
      };
    const verdict = this.#verdict(spec, [], d);
    if (verdict === "worked")
      return {
        ok: true,
        text: `${tool}: working. ${d.via === "check" ? "Its check" : "The same call"} passed under watch${d.watched ? "" : " (without the sandbox's lines)"}.`,
      };
    if (verdict === undefined)
      return d.ownError
        ? {
            ok: true,
            text: `${tool}: the re-run failed with its own error (not a permission or sandbox failure): the cause looks outside FUSHI's setup (the input, a login, the service).`,
          }
        : d.watched
          ? {
              ok: true,
              text: `${tool}: the re-run failed, and FUSHI's sandbox refused it nothing it could see: the cause looks outside FUSHI's setup (the input, a login, the service).`,
            }
          : {
              ok: false,
              text: `${tool}: the re-run failed, but FUSHI couldn't read its sandbox's lines (its log reader didn't start), so it can't say what stopped it; \`fushi doctor\` shows the log reader's state.`,
            };
    const row = this.#enter(
      spec,
      verdict.state,
      verdict.reason,
      verdict.source,
      d.via === "rerun" ? fresh?.origin : undefined,
      undefined,
      d.via === "rerun" ? fresh?.sessionId : undefined,
    );
    return { ok: true, text: `${tool}: ${words(tool, this.#sessionRow(tool, row, effectiveViewer))}` };
  }

  /**
   * At load (a start, an install, an upgrade) or when programs changed: runs the checks of `names` (all
   * tools with a check when absent), at most two at once; a failing one is diagnosed. A tool without a check
   * whose pack or FUSHI's version moved since its problem was recorded is unknown again.
   */
  async checkAll(names?: readonly string[]): Promise<void> {
    const tools = this.#o.tools().filter((t) => names === undefined || names.includes(t.name));
    for (const t of tools) {
      if (t.check) continue;
      const row = toolHealthRow(this.#o.db, t.name);
      if (!row || (row.state !== "setup" && row.state !== "failing")) continue;
      const pack = this.#o.packOf(t.name);
      if (row.fushiVersion !== this.#o.version || (pack?.hash !== undefined && row.packHash !== pack.hash)) {
        putToolHealth(this.#o.db, {
          ...row,
          state: "unknown",
          reason: undefined,
          since: this.#now().toISOString(),
        });
        this.#o.notices.clear(`tool-health:${t.name}`);
        this.#diagnosedIn.delete(t.name);
        this.#seen.delete(t.name);
        this.#clearObservations(t.name);
      }
    }
    const checked = tools.filter((t) => t.check);
    for (let i = 0; i < checked.length; i += CHECKS_AT_ONCE) {
      if (this.#o.stopped() || this.#closed) return;
      await Promise.all(checked.slice(i, i + CHECKS_AT_ONCE).map((t) => this.#checkOne(t)));
    }
  }

  async #checkOne(spec: ToolSpec): Promise<void> {
    const check = checkSpec(spec);
    if (!check) return;
    try {
      let s: RunSignals | undefined;
      const r = await this.#o.run(
        check,
        {},
        {
          kind: "tool.check",
          signal: this.#abort.signal,
          signals: (x) => {
            s = x;
          },
          repos: { repos: [] },
          tagged: () => {},
        },
      );
      if (s?.stopped || r.outcome === "refused" || !this.#current(spec)) return;
      if (r.outcome === "ok") {
        this.#worked(spec, "check", []);
        return;
      }
      // A failing check is diagnosed (once per state), else judged on its own signals.
      const benign = this.#benign(spec.name);
      const evidence = signalBlocks(s).filter((b) => !this.#isBenign(benign, b));
      const d = this.#mayDiagnose(spec, "auto")
        ? await this.#diagnoseOnce(spec, undefined, this.#abort.signal)
        : undefined;
      if (!this.#current(spec)) return;
      const verdict = this.#verdict(spec, evidence, d);
      if (verdict === "worked") return;
      this.#recordRawHosts(spec.name, s, benign);
      this.#enter(
        spec,
        verdict?.state ?? "failing",
        verdict?.reason ?? { blocks: [], certainty: "likely", via: "check" },
        verdict?.source ?? "check",
      );
    } catch (err) {
      this.#o.log?.(`tool health: ${spec.name}: check not run: ${(err as Error).message}`);
    }
  }

  /**
   * Each loaded tool's line for `pack_request show`, FUSHI's words only; for a setup problem whose fix its
   * pack can declare, the exact `pack_request change` that has FUSHI's pack editor apply it (owner decisions
   * 2026-12-11, 2026-12-19: the fix as the request's suggestion). Observed host/folder names are shown only
   * when visible to `viewer` (F1).
   */
  lines(viewer?: SessionViewer): string[] {
    const reports = this.report(viewer);
    return reports.map((r) => `- ${r.tool}: ${r.words}${this.#changeLine(r, viewer, false)}`);
  }

  /**
   * The `pack_request change` that declares a setup problem's fix, as `show` names it, then the owner's own
   * `/fushi fix <tool>` (2026-12-11), which applies it from any conversation; "" when none. Validated
   * blocked hosts and writable folders observed by FUSHI are included only when visible to `viewer` (F1);
   * credential file paths under a folder stay owner-command only.
   */
  #changeLine(r: ToolHealthReport, viewer?: SessionViewer, syncAudit = true): string {
    if (r.state !== "setup" || !r.pack || BUNDLED_PACKS.has(r.pack)) return "";
    const row = toolHealthRow(this.#o.db, r.tool);
    const reason = (row ? this.#sessionRow(r.tool, row, viewer, syncAudit) : undefined)?.reason as
      | HealthReason
      | undefined;
    const ops = fixOps(r.tool, reason?.blocks ?? []);
    const fix = this.fixFor(r.tool);
    const command = fix.ok ? `\`/fushi fix ${r.tool}\`` : undefined;
    if (ops.length === 0)
      return command ? `; the owner sees the exact fix and can apply it on one card with ${command}` : "";
    return `; if the owner wants that, FUSHI's pack editor applies it on one card (\`pack_request\` \`change\` with pack ${r.pack}, this fix as \`suggestion\`): ${JSON.stringify(ops)}${command ? `, or the owner sends ${command}` : ""}`;
  }

  /** Each loaded tool's health, for `daemon.status`, doctor (`viewer: { all: true }`) and `show`. */
  report(viewer?: SessionViewer): ToolHealthReport[] {
    if (viewer) {
      const cutoff = new Date(this.#now().getTime() - OBSERVATION_MAX_AGE_MS).toISOString();
      this.#syncAuditCache(cutoff);
    }
    const tools = this.#o.tools();
    const watched = this.#watching();
    const rows = new Map(tools.map((t) => [t.name, toolHealthRow(this.#o.db, t.name)]));
    return tools.slice(0, 200).map((t) => {
      const row = rows.get(t.name);
      const own = t.check !== undefined || rerunnable(t);
      // A tool with neither is diagnosed from its own calls while they are watched (`captureCalls`), unless its
      // last failed call ran without a reader.
      const calls = this.#calls.get(t.name);
      const unwatched = watched && calls?.failed?.watched === false;
      const diagnosable = own || (watched && !unwatched);
      let w = row ? words(t.name, this.#sessionRow(t.name, row, viewer, false)) : "not checked yet";
      if (!row || row.state === "unknown") {
        const sib = this.#siblingOf(t, tools, (n) => rows.get(n));
        if (sib) w += `; may be the same as ${sib.name} (same program, no keychain)`;
      }
      if (!own)
        w += `; ${unwatched ? couldntWatch(calls) : watched ? FROM_CALLS : "FUSHI can't diagnose it (no check, it isn't re-runnable, and its calls aren't watched)"}`;
      const pack = this.#o.packOf(t.name);
      return {
        tool: t.name,
        ...(pack ? { pack: pack.name } : {}),
        state: row?.state ?? "unknown",
        ...(row ? { since: row.since } : {}),
        words: w,
        diagnosable,
      };
    });
  }
}

/** `#lastFailed`'s key: the session and the tool. */
function lastKey(sessionId: string | undefined, tool: string): string {
  return `${sessionId ?? ""}\0${tool}`;
}

/** Benign keys, at most `BENIGN_PER_KIND` of each kind, the newest kept: a flood of one kind evicts no other. */
function capBenign(keys: readonly string[]): string[] {
  const per = new Map<string, string[]>();
  for (const k of keys) {
    const kind = k.split(":")[0] as string;
    const list = per.get(kind) ?? [];
    list.push(k);
    per.set(kind, list);
  }
  return [...per.values()].flatMap((l) => l.slice(-BENIGN_PER_KIND));
}

/** A manifest's identity: its tool's name and its pack's files hash (a reload that changes it, changes this). */
function specKey(spec: ToolSpec): string {
  return `${spec.name}@${spec.packHash ?? ""}`;
}

/** Blocks, each key once, verdict kinds first, at most 4. */
function merge(a: readonly Block[], b: readonly Block[]): Block[] {
  const out = new Map<string, Block>();
  for (const x of [...a, ...b]) if (!out.has(x.key)) out.set(x.key, x);
  return [...out.values()]
    .sort((x, y) => Number(VERDICT_KINDS.has(y.kind)) - Number(VERDICT_KINDS.has(x.kind)))
    .slice(0, 4);
}

function pause(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** "the Keychain and the host x": what was refused. */
function whatList(blocks: readonly Block[], forOwner = false): string {
  return list(blocks.map((b) => (forOwner ? (b.owner?.what ?? b.what) : b.what)));
}

/** "a, b and c". */
export function list(w: readonly string[]): string {
  return w.length <= 1 ? (w[0] ?? "") : `${w.slice(0, -1).join(", ")} and ${w.at(-1)}`;
}

/** "If it is meant to use the Keychain, its pack needs keychain: true": conditional, widening fixes only. */
function fixList(tool: string, blocks: readonly Block[], who: "its pack needs" | "add"): string {
  // The owner's notice ("add") may use the owner's detail; a session's text never does.
  const fixOf = (b: Block) =>
    who === "add" && b.owner?.fix !== undefined
      ? { fix: b.owner.fix, meant: b.owner.meant }
      : { fix: b.fix, meant: b.meant };
  return blocks
    .map(fixOf)
    .filter((f) => f.fix !== undefined && f.meant !== undefined)
    .map((f) =>
      who === "add"
        ? `If ${tool} is meant to ${f.meant}, add \`${f.fix}\` to it`
        : `if it is meant to ${f.meant}, its pack needs ${f.fix}`,
    )
    .join("; ");
}

/**
 * A setup problem's pack fixes as `pack_request change` operations on the tool's entry: `keychain: true` sets
 * a flag, `credentials: [~/.netrc]` adds an item. `show` passes the blocks a session may see (`Block.fix`),
 * never the owner's own (a path the tool chose, a host); `/fushi fix`, the owner's own command, passes those
 * too (`FixItem.fix`: `hosts: [api.example.com]`, `writable: [~/.acme-cache]`).
 */
export function fixOps(
  tool: string,
  blocks: ReadonlyArray<Pick<Block, "fix">>,
): Array<{ op: "set" | "add"; tool: string; path: string[]; value: unknown }> {
  const out: Array<{ op: "set" | "add"; tool: string; path: string[]; value: unknown }> = [];
  for (const b of blocks) {
    const f = b.fix ?? "";
    const flag = /^([a-z][A-Za-z]*): true$/.exec(f);
    const item = /^([a-z][A-Za-z]*): \[([^\]]+)\]$/.exec(f);
    if (flag) out.push({ op: "set", tool, path: [flag[1] as string], value: true });
    else if (item) out.push({ op: "add", tool, path: [item[1] as string], value: item[2] as string });
  }
  return out;
}

/** How the problem was seen, in words. */
function seenHow(tool: string, r: HealthReason, forOwner = false): string {
  const what = whatList(r.blocks, forOwner);
  const kept = `its sandbox kept it from ${what}`;
  if (r.via === "check") return `when FUSHI re-ran ${tool}'s check under watch, ${kept}`;
  if (r.via === "rerun") return `when FUSHI re-ran the same call under watch, ${kept}`;
  return `FUSHI's sandbox kept ${tool} from ${what}`;
}

/** How a tool with no check, not safe to run again, is diagnosed while its calls are watched. */
const FROM_CALLS = "diagnosed from its calls (no check, and it isn't re-runnable)";

/** A tool FUSHI judges from its calls, as this fushid saw them (`ToolHealth.#calls`). */
interface ToolCalls {
  watched: number;
  missed: number;
  /** Its last failed call: whether a reader watched it. */
  failed?: { watched: boolean; at: string };
  /** Why its last call ran without a reader, in FUSHI's words (`missWords`). */
  miss?: { at: string; why: string };
}

/**
 * Why a call ran without its reader, in FUSHI's fixed words: never the reader's own error text (a spawn's
 * message, the stream's exit), which the session would then read.
 */
function missWords(unavailable: string): string {
  if (/no header/.test(unavailable)) return "its log reader didn't attach in time";
  if (/platform/.test(unavailable)) return "this machine has no sandbox log to read";
  if (unavailable === "stopped") return "the call was stopped before its log reader attached";
  return "its log reader couldn't start";
}

/** A tool whose last failed call ran unwatched: what FUSHI can say, which is nothing about the cause. */
function couldntWatch(calls: ToolCalls | undefined): string {
  const miss = calls?.miss;
  const why = miss ? ` (${miss.why}, at ${miss.at.slice(0, 16).replace("T", " ")})` : "";
  return `FUSHI couldn't watch its last failed call${why}, so it can't say what stopped it; \`fushi doctor\` shows the log reader's state`;
}

/**
 * `pack_request diagnose` of a tool diagnosed from its calls: FUSHI's recorded verdict, nothing run. Its calls
 * are judged as they end, so there is nothing more to look at. It says a failure looks outside FUSHI's setup
 * only when its last failed call was watched; one that ran without a reader gets no word on the cause.
 */
function fromCalls(
  tool: string,
  row: ToolHealthRow,
  calls: ToolCalls | undefined,
): { ok: boolean; text: string } {
  const out = row.state === "setup" || row.state === "failing";
  if (calls?.failed?.watched === false)
    return { ok: false, text: `${tool}: ${out ? `${words(tool, row)}; ` : ""}${couldntWatch(calls)}.` };
  if (out) return { ok: true, text: `${tool}: ${words(tool, row)} (diagnosed from its calls)` };
  const state = row.state === "working" ? `${words(tool, row)}; ` : "";
  if (calls?.failed === undefined)
    return {
      ok: true,
      text: `${tool}: ${state}${FROM_CALLS}: no call of it has failed since FUSHI started.`,
    };
  return {
    ok: true,
    text: `${tool}: ${state}${FROM_CALLS}: none has shown its sandbox refusing it anything FUSHI could see, so a failure of it looks outside FUSHI's setup (the input, a login, the service), though the system log can miss a line.`,
  };
}

/** The tool's state in FUSHI's words: `show`, doctor, the audit row. */
export function words(tool: string, row: ToolHealthRow): string {
  const since = row.since.slice(0, 16).replace("T", " ");
  if (row.state === "working")
    return `working (last good run ${(row.lastOkAt ?? row.since).slice(0, 16).replace("T", " ")})`;
  if (row.state === "unknown") return "not checked yet";
  const r = row.reason as HealthReason | undefined;
  if (row.state === "failing" || !r || r.blocks.length === 0)
    return `out of service since ${since}: its check fails, and FUSHI's sandbox refused it nothing FUSHI could see`;
  const lead = r.certainty === "blocked" ? "out of service" : "likely out of service";
  const fixes = fixList(tool, r.blocks, "its pack needs");
  return `${lead} since ${since} (FUSHI setup): its sandbox ${r.certainty === "blocked" ? "keeps it from" : "likely keeps it from"} ${whatList(r.blocks)}${fixes ? `; ${fixes}` : ""}`;
}

/** The session's text for an out-of-service tool (the reason after `failed: `). */
export function sessionText(tool: string, row: ToolHealthRow, owner: boolean): string {
  const r = row.reason as HealthReason | undefined;
  const failing = row.state === "failing" || !r || r.blocks.length === 0;
  if (!owner)
    return failing
      ? "out of service: FUSHI's own check of this tool fails too (not your input); the owner has been told."
      : `${r?.certainty === "blocked" ? "a FUSHI setup problem" : "likely a FUSHI setup problem"} (not your input); the owner has been told.`;
  const rules =
    "Don't retry it, don't suggest changing how this machine stores logins or turning a safeguard off, and offer another tool only if pack_request show says it works.";
  if (failing)
    return `out of service: FUSHI's own check of ${tool} fails too, and its sandbox refused it nothing FUSHI could see (the cause may be a login, the service or the network); not your input. The owner has been told. ${rules}`;
  const lead = r.certainty === "blocked" ? "a FUSHI setup problem" : "likely a FUSHI setup problem";
  const fixes = fixList(tool, r.blocks, "its pack needs");
  return `${lead}, not your input: ${seenHow(tool, r)}${r.blocks.some((b) => b.fix) ? ", which its pack doesn't declare" : ""}.${fixes ? ` ${capital(fixes)}.` : ""} The owner has been told. ${rules}`;
}

/** The owner's notice for a setup problem or failure. */
export function ownerText(
  spec: ToolSpec,
  row: ToolHealthRow,
  siblings: readonly string[],
  pack?: string,
): string {
  const tool = spec.name;
  const r = row.reason as HealthReason | undefined;
  const where = pack ? ` (pack ${pack})` : "";
  const reg = r?.regressed;
  const since = reg
    ? reg.fromVersion && reg.toVersion && reg.fromVersion !== reg.toVersion
      ? ` It worked on ${reg.fromVersion}; this is since FUSHI ${reg.toVersion}.`
      : reg.packChanged
        ? " It worked before its pack changed."
        : ""
    : "";
  if (row.state === "failing" || !r || r.blocks.length === 0)
    return `${tool}${where} is out of service: it failed, and its own check fails too, but its sandbox refused it nothing FUSHI could see, so the cause is likely outside FUSHI's setup (a login, the service, the network).${since} \`fushi doctor\` lists it. Sessions hear it is out of service until a check or call passes.`;
  const lead = r.certainty === "blocked" ? "A FUSHI setup problem" : "Likely a FUSHI setup problem";
  const fixes = fixList(tool, r.blocks, "add");
  const keychain = r.blocks.some((b) => b.kind === "keychain")
    ? " (`keychain` lets the program read any Keychain item `security` made)"
    : "";
  const sib =
    siblings.length > 0
      ? ` ${siblings.join(", ")} run${siblings.length === 1 ? "s" : ""} the same program without that too.`
      : "";
  const declarable = r.blocks.some((x) => (x.owner?.fix ?? x.fix) !== undefined);
  const none =
    r.certainty === "blocked"
      ? " No declaration allows that: the tool can't work in FUSHI's sandbox as it is."
      : " No declaration allows that, so if that is what stops it, the tool can't work in FUSHI's sandbox as it is.";
  // The owner's own command (2026-12-11) applies it from any conversation, one that read outside content too.
  const command = fixes !== "" && pack !== undefined && !BUNDLED_PACKS.has(pack);
  const how = command
    ? "make it yourself and ask me to install the update, or have me make it."
    : "ask me to make that change (one card shows you the edit, then I install it), or make it yourself and ask me to install the update.";
  return `${lead}: ${tool}${where} failed. ${capital(seenHow(tool, r, true))}${declarable ? ", which its manifest doesn't declare" : ""}.${since}${fixes ? ` ${fixes} in tools.yaml in the pack's source folder${keychain}: ${how}` : none}${sib} Until a check or call passes, sessions hear it is ${r.certainty === "blocked" ? "" : "likely "}out of service.${command ? ` To have me make it on one card (the edit, then the install), send \`/fushi fix ${tool}\`.` : ""}`;
}

const capital = (s: string) => (s === "" ? s : `${s[0]?.toUpperCase()}${s.slice(1)}`);
