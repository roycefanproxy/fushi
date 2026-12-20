// FUSHI changing its own config for the owner (owner decision 2026-12-03, walkthrough config-requests.md):
// what an owner DM session's `config_request` shows and asks for. `show` reads config.yaml or repos.yaml as
// it is, with the places a request may change. A `change` is a list of typed operations (set or remove a
// key path, add or drop a list item) on one of the two files, planned read-only first: applied to the YAML
// document in memory (comments and order kept), then checked as fushid's loader checks the file at start
// (its `schemaVersion`, the schema, each repo entry's paths). A request is refused before any card when it
// touches a place outside the allowlist below, or changes anything an operation didn't name (a YAML alias
// shares nodes), doesn't load, changes nothing, or would make a card too long to show whole.
//
// The allowlist is the whole of what FUSHI may change. Everything else is the owner's own edit at the
// terminal, above all the safety core: the sandbox and the network floor's switches (`trustedFolders`,
// `sessions.env`, `process`), the taint rules (`sessions.taint`, and what a marked DM keeps:
// `sessions.ownerDm`, owner decision 2026-12-13), the reply checks (`replies.overlap*`,
// `maxRewrites`, `identifierPatterns`), where upgrades come from (`upgrade`), the researcher's fail-closed
// switch (`research.internalNetwork`), the adapter, a repo's own record of what the owner approved
// (`remoteInode`), its home reads (`readsHome`), and anything about a setup step that runs dependency
// install scripts (`scripts: on`): the step itself, and its repo's remote, branch and folders. A setup step
// FUSHI writes is one of a short allowlist per kind (`SETUP_FORMS`: a package manager's install, a build
// tool's target); any other is the owner's own. The owner's identity, the ACL, secrets, the kill switch and
// the cards themselves live outside these files and no request reaches them.
//
// A pack source a change adds or changes is checked by fushid itself (src/core/packs/source-dir.ts
// `checkPackSource`, owner decision 2026-12-04), against the live limits an install card uses (the write
// grants and writable folders) and the pinned snapshots: a folder only the owner writes, no link a session
// could repoint, there, with a pack.yaml at its top naming the pack. One that isn't is refused in fushid's
// own words (naming a subfolder that holds the pack); the card says the version it held. A session never
// needs to look into the folder itself, and nothing written in it reaches the session.
//
// A plan pins the request: the file's sha256 before and after, stored with the approval with the card's
// text. The card names key paths only in its summary (which the audit keeps); values appear only in its
// change block. The owner's tap applies exactly that: the file must still be the one the card was made
// from, and the same operations must give the same bytes; then a backup beside it, a record of the change
// (./trial.ts), the file written atomically (if nothing wrote it meanwhile), read back, and fushid
// restarts to load it, on trial.
import { statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Document, isMap, isSeq, parse, parseDocument } from "yaml";
import { canonicalJson } from "../canonical.ts";
import { BUNDLED_PACKS } from "../packs/load.ts";
import {
  checkPackSource,
  type PackSource,
  type SourceCheck,
  sourceLimits,
  sourceWhere,
} from "../packs/source-dir.ts";
import { researchReadiness } from "../research/config.ts";
import { ConfigError, type Paths, resolveRepo, stampOf } from "./load.ts";
import { PersonaConfig, RepoRegistry, remoteProblem } from "./schema.ts";
import {
  type ConfigChangeRecord,
  type ConfigTarget,
  changeRecordFile,
  clearChangeRecord,
  newChangeId,
  readText,
  sha256,
  writeChangeRecord,
} from "./trial.ts";
import { CONFIG_FILE, versionProblem } from "./version.ts";
import { addInternalHost, issueLine, unchangedSince, writeBackupBeside, writeFileAtomic } from "./write.ts";

export type { ConfigTarget } from "./trial.ts";

export const CONFIG_TARGETS = ["config", "repos"] as const;
export const CONFIG_ACTIONS = ["show", "change"] as const;
export const CONFIG_OPS = ["set", "unset", "add", "drop"] as const;
export type ConfigOpName = (typeof CONFIG_OPS)[number];

/** At most this many operations in one request. */
export const MAX_OPS = 10;
/** One value, as JSON, at most. */
export const MAX_VALUE_CHARS = 4_000;
/** The file after the change, at most. */
export const MAX_FILE_CHARS = 256 * 1024;
/** `show`'s answer, at most. */
export const SHOW_MAX_CHARS = 20_000;
/** A card is shown whole or not at all (the desk keeps 8,000 characters): its text, warnings and diff lines. */
export const DETAIL_MAX_CHARS = 6_000;
export const WIDEN_MAX_LINES = 15;
export const DIFF_MAX_LINES = 40;
/** A setup step FUSHI writes: its command's items, and each item's length. */
export const SETUP_MAX_ITEMS = 20;
export const SETUP_MAX_ITEM_CHARS = 200;
/** A key path's segments, at most. */
const MAX_DEPTH = 6;
/** Seconds between the tap and the restart (the session's reply goes out first). */
export const RESTART_DELAY_S = 15;

const FILE_NAME: Record<ConfigTarget, string> = { config: "config.yaml", repos: "repos.yaml" };

/** One key: letters, digits, `.`, `_` and `-` (a repo ID may hold a dot), never a list index. */
const SEGMENT = /^(?![0-9]+$)[A-Za-z0-9._-]{1,64}$/;
/** One line of printable text: no newline, no control or format characters. */
const ONE_LINE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;
/** What a card's markdown would read as code or markup. */
const CARD_MARKUP = /[`<>]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Keys whose strings name a place, a host or a branch: printable ASCII only (no lookalike letters). */
const ASCII_KEYS = new Set([
  "dir",
  "source",
  "path",
  "remote",
  "git",
  "ref",
  "checkout",
  "gitDir",
  "hosts",
  "internalHosts",
  "docHosts",
  "publicDocHosts",
  "private",
  "multiTenant",
  "credentialed",
  "writable",
  "readable",
  "domains",
  "defaultBranch",
  "branchPrefix",
  "skillsDir",
  "command",
  "follow",
  "checks",
]);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

export interface ConfigOp {
  op: ConfigOpName;
  /** The key path: `["sessions", "hostKinds", "credentialed"]`; in repos.yaml `["repos", "<id>", …]`. */
  path: string[];
  /** For `set`, `add` and `drop`. */
  value?: unknown;
}

export interface ConfigRequestInput {
  action: (typeof CONFIG_ACTIONS)[number];
  file: ConfigTarget;
  ops?: ConfigOp[];
  /** fushid's own: the file's sha256 the card was made from, and after the change (ignored when sent). */
  pinned?: { base: string; after: string };
}

/**
 * A place a request may change: a key path (`*`: any one key, or a repo's ID) and how. `value`: set or
 * remove it, or a key inside it (a map's); `list`: that too, and add or drop one item; `entry`: add a new
 * entry of a map or of the repo list (each of its keys a `value` or `list` place below it) or remove one.
 */
export interface Changeable {
  path: readonly string[];
  as: "value" | "list" | "entry";
}

const at = (p: string, as: Changeable["as"] = "value"): Changeable => ({ path: p.split("."), as });

/** config.yaml: what FUSHI may change (everything else is the owner's). */
export const CONFIG_CHANGEABLE: readonly Changeable[] = [
  at("packs", "list"),
  at("packSources.*", "entry"),
  at("packSources.*.dir"),
  at("packSources.*.source"),
  at("packSources.*.path"),
  at("skills.sources.*", "entry"),
  at("skills.sources.*.git"),
  at("skills.sources.*.ref"),
  at("skills.sources.*.paths", "list"),
  at("skills.checkEveryHours"),
  at("logins", "list"),
  at("backfill.lookBackHours"),
  at("backfill.maxMessagesPerChat"),
  at("alerts.pollSeconds"),
  at("sessions.internalHosts", "list"),
  at("sessions.publicDocHosts", "list"),
  at("sessions.docHosts", "list"),
  at("sessions.hostKinds.private", "list"),
  at("sessions.hostKinds.multiTenant", "list"),
  at("sessions.hostKinds.credentialed", "list"),
  ...[
    "maxRunningTurns",
    "maxCodingTurns",
    "maxCodingSessions",
    "maxWarmProcesses",
    "warmMinutes",
    "backgroundLimitMinutes",
    "styleEntryMaxChars",
    "followUps",
    "followUpCap",
    "bashTimeoutSeconds",
  ].map((k) => at(`sessions.${k}`)),
  ...["diskPauseGiB", "diskResumeGiB", "idleCardDays", "idleCloseDays", "mrCheckMinutes"].map((k) =>
    at(`coding.${k}`),
  ),
  ...[
    "maxOpenEpisodes",
    "maxTopics",
    "episodeIdleDays",
    "activeWindowMinutes",
    "askWindowDmMinutes",
    "askWindowGroupMinutes",
    "askWindowMinutes",
    "chatWindowMinutes",
    "modelTimeoutMs",
    "alertEpisodesPerHour",
  ].map((k) => at(`routing.${k}`)),
  ...["autoPerHour", "suggestPerDay", "archiveAfterDays", "nudgeAfterDays"].map((k) => at(`topics.${k}`)),
  at("voice.on"),
  at("voice.stickers"),
  at("replies.minGapMs"),
  at("replies.progressAfterMs"),
  at("replies.resendWithinMinutes"),
  at("evals.record"),
  at("company.domains", "list"),
  at("research.enabled"),
  at("logs.maxMiB"),
  at("logs.keep"),
];

/** repos.yaml: what FUSHI may change (a repo's `id`, `remoteInode`, `readsHome` and the retired keys are not). */
export const REPOS_CHANGEABLE: readonly Changeable[] = [
  at("fetch.everyMinutes"),
  at("repos.*", "entry"),
  ...[
    "name",
    "purpose",
    "groupRead",
    "remote",
    "checkout",
    "commitAs",
    "gitDir",
    "defaultBranch",
    "branchPrefix",
    "allow",
    "worktreeName",
    "skillsDir",
    "services",
    "checks",
  ].map((k) => at(`repos.*.${k}`)),
  ...["follow", "writable", "readable", "hosts", "knowledge", "setup"].map((k) => at(`repos.*.${k}`, "list")),
];

const CHANGEABLE: Record<ConfigTarget, readonly Changeable[]> = {
  config: CONFIG_CHANGEABLE,
  repos: REPOS_CHANGEABLE,
};

/** `sessions.hostKinds.private`, `repos[app].allow`. */
export function showPath(target: ConfigTarget, path: readonly string[]): string {
  if (target === "repos" && path[0] === "repos" && path.length >= 2)
    return [`repos[${path[1]}]`, ...path.slice(2)].join(".");
  return path.join(".");
}

/** The allowlist as `show` prints it. */
export function changeableLines(target: ConfigTarget): string[] {
  return CHANGEABLE[target].map(
    (c) =>
      `${showPath(target, c.path as string[]).replace(/\[\*\]/, "[<id>]")}${c.as === "list" ? " (a list: add, drop, set)" : c.as === "entry" ? " (an entry: add or remove)" : ""}`,
  );
}

function matches(rule: readonly string[], path: readonly string[]): boolean {
  return rule.every((s, i) => s === "*" || s === path[i]);
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((s, i) => s === path[i]);
}

/** The longest rule whose path is the start of `path`. */
function ruleFor(target: ConfigTarget, path: readonly string[]): Changeable | undefined {
  let best: Changeable | undefined;
  for (const r of CHANGEABLE[target])
    if (r.path.length <= path.length && matches(r.path, path) && (!best || r.path.length > best.path.length))
      best = r;
  return best;
}

/** How `valueProblem` reads a value: config's card shows values inline; a pack's shows them in a code block. */
export interface ValueRules {
  /** Strings may hold a backtick, `<` or `>` (a pack change's card shows every value inside a code block). */
  markup?: boolean;
  /** More keys whose strings name a place or a host: printable ASCII only. */
  ascii?: ReadonlySet<string>;
}

/**
 * Why a value isn't one a request may carry, or undefined: plain bounded JSON; strings one printable line
 * without a backtick, `<` or `>` (they would read as code or markup on the card; `markup` allows them); under
 * a key that names a place, a host or a branch, printable ASCII only.
 */
export function valueProblem(
  v: unknown,
  key: string | undefined,
  depth = 0,
  rules: ValueRules = {},
): string | undefined {
  if (depth > MAX_DEPTH) return "the value is nested too deep";
  if (v === null || typeof v === "boolean") return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? undefined : "a number must be finite";
  if (typeof v === "string") {
    if (!ONE_LINE.test(v)) return "a value holds a line break or a control character";
    if (!rules.markup && CARD_MARKUP.test(v)) return "a value can't hold a backtick, `<` or `>`";
    if (key !== undefined && (ASCII_KEYS.has(key) || rules.ascii?.has(key)) && !PRINTABLE_ASCII.test(v))
      return `\`${key}\` takes printable ASCII only`;
    return undefined;
  }
  if (Array.isArray(v)) {
    if (v.length > 200) return "a list of more than 200 items";
    for (const x of v) {
      const p = valueProblem(x, key, depth + 1, rules);
      if (p) return p;
    }
    return undefined;
  }
  if (typeof v === "object") {
    if (Object.getPrototypeOf(v) !== Object.prototype) return "a value is plain JSON";
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k) || !ONE_LINE.test(k) || CARD_MARKUP.test(k) || k.length > 64)
        return `\`${k.replace(/[`<>]/g, "?").slice(0, 40)}\` isn't a key`;
      const p = valueProblem(x, k, depth + 1, rules);
      if (p) return p;
    }
    return undefined;
  }
  return "a value is plain JSON";
}

/**
 * One operation as fushid reads it (`op`, a key path, a value), or why it isn't one: `config_request`'s
 * and a pack change's. `keys` names the fields an operation may carry beyond `op`, `path` and `value`
 * (returned in `rest`, unchecked), and `only` the refusal's words for them. `maxChars`: the value's limit as
 * JSON for this operation, when the caller holds it to a limit of its own (`MAX_VALUE_CHARS` otherwise).
 */
export function readOp(
  raw: unknown,
  which: string,
  o: {
    keys?: readonly string[];
    only?: string;
    rules?: ValueRules;
    maxChars?: (raw: Readonly<Record<string, unknown>>) => number | undefined;
  } = {},
): { op: ConfigOp; rest: Record<string, unknown> } | { refused: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { refused: `${which} isn't one` };
  const r = raw as Record<string, unknown>;
  const extra = o.keys ?? [];
  if (Object.keys(r).some((k) => k !== "op" && k !== "path" && k !== "value" && !extra.includes(k)))
    return { refused: `${which}: ${o.only ?? "only `op`, `path` and `value`"}` };
  if (typeof r.op !== "string" || !(CONFIG_OPS as readonly string[]).includes(r.op))
    return { refused: `${which}: \`op\` is set, unset, add or drop` };
  if (
    !Array.isArray(r.path) ||
    r.path.length === 0 ||
    r.path.length > MAX_DEPTH ||
    !r.path.every((s) => typeof s === "string" && SEGMENT.test(s) && !FORBIDDEN_KEYS.has(s))
  )
    return { refused: `${which}: \`path\` is a list of 1 to ${MAX_DEPTH} keys (no list positions)` };
  const rest = Object.fromEntries(extra.filter((k) => k in r).map((k) => [k, r[k]]));
  const op = r.op as ConfigOpName;
  if (op === "unset") {
    if ("value" in r && r.value !== undefined) return { refused: `${which}: \`unset\` takes no value` };
    return { op: { op, path: [...(r.path as string[])] }, rest };
  }
  if (!("value" in r) || r.value === undefined) return { refused: `${which}: \`${op}\` needs a value` };
  const bad = valueProblem(r.value, (r.path as string[]).at(-1), 0, o.rules);
  if (bad) return { refused: `${which}: ${bad}` };
  let json: string;
  try {
    json = JSON.stringify(r.value);
  } catch {
    return { refused: `${which}: the value isn't plain JSON` };
  }
  const max = o.maxChars?.(r) ?? MAX_VALUE_CHARS;
  if (json.length > max) return { refused: `${which}: the value is over ${max} characters` };
  return { op: { op, path: [...(r.path as string[])], value: JSON.parse(json) as unknown }, rest };
}

/** A request as fushid reads it, or why it isn't one. */
export function asConfigRequest(input: Record<string, unknown>): ConfigRequestInput | { refused: string } {
  const action = input.action;
  if (typeof action !== "string" || !(CONFIG_ACTIONS as readonly string[]).includes(action))
    return { refused: "`action` is show or change" };
  const file = input.file;
  if (typeof file !== "string" || !(CONFIG_TARGETS as readonly string[]).includes(file))
    return { refused: "`file` is config or repos" };
  if (action === "show") {
    if (input.ops !== undefined) return { refused: "`show` takes only `file`" };
    return { action: "show", file: file as ConfigTarget };
  }
  if (!Array.isArray(input.ops) || input.ops.length === 0) return { refused: "`change` needs `ops`" };
  if (input.ops.length > MAX_OPS) return { refused: `at most ${MAX_OPS} operations in one request` };
  const ops: ConfigOp[] = [];
  for (const [n, raw] of input.ops.entries()) {
    const r = readOp(raw, `operation ${n + 1}`);
    if ("refused" in r) return r;
    ops.push(r.op);
  }
  const p = input.pinned;
  const pinned =
    typeof p === "object" &&
    p !== null &&
    typeof (p as { base?: unknown }).base === "string" &&
    typeof (p as { after?: unknown }).after === "string"
      ? { base: (p as { base: string }).base, after: (p as { after: string }).after }
      : undefined;
  return { action: "change", file: file as ConfigTarget, ops, ...(pinned ? { pinned } : {}) };
}

/** The key an approved request is remembered by: its parsed input, canonical. */
export function configRequestKey(input: Record<string, unknown>): string {
  const r = asConfigRequest(input);
  return `config_request ${canonicalJson("refused" in r ? input : r)}`;
}

/** A change's card (the desk's publish card: src/core/approvals/store.ts `PublishShown`). */
export interface ConfigShown {
  kind: "config_request";
  title: string;
  /** Key paths only: the guard's audit keeps it. */
  summary: string;
  detail: string;
  run: string;
}

export interface ConfigPlan {
  /** What runs on the tap: the operations and the file's hashes before and after. */
  input: { action: "change"; file: ConfigTarget; ops: ConfigOp[]; pinned: { base: string; after: string } };
  shown: ConfigShown;
  /** The card's other lines: the backup, the restart and trial, the loader's notes. */
  reasons: string[];
}

export interface ConfigRequestsOptions {
  files: Record<ConfigTarget, string>;
  /** The persona folder: where the change record goes, and repo paths resolve. */
  paths: Pick<Paths, "persona" | "personaDir" | "home" | "reposDir" | "worktreesDir">;
  /** Why no change can be made now (an upgrade under way or on trial), or undefined. */
  blocked?: () => string | undefined;
  /** Notes on the repos as fushid would load them after the change (coding refused, and why). */
  reposNotes?: (raw: RepoRegistry) => string[];
  /**
   * What a pack source holds now (src/core/packs/install.ts `PackRequests.check`: the live write grants and
   * writable folders, the pinned snapshots). Default: a folder checked against the fixed limits only; a
   * skills source's path not checked.
   */
  checkPackSource?: (name: string, source: PackSource) => SourceCheck;
  /** After a change is written: fushid restarts shortly, to load it on trial. */
  restart: (r: ConfigChangeRecord) => void;
  now?: () => Date;
}

/** A pack source the change adds or changes, as fushid found it (one with a problem is refused). */
interface CheckedSource {
  name: string;
  source: PackSource;
  check: Exclude<SourceCheck, { state: "problem" }>;
}

/** The file as read and the change applied to it in memory. */
interface Computed {
  text: string | undefined;
  mode: number;
  stamp: string;
  after: string;
  beforeRaw: unknown;
  afterRaw: unknown;
  beforeParsed: unknown;
  afterParsed: unknown;
  /** config.yaml: the pack sources it adds or changes, each checked. */
  sources: CheckedSource[];
}

type Refusal = { ok: false; reason: string };

export class ConfigRequests {
  readonly #o: ConfigRequestsOptions;
  readonly #now: () => Date;
  readonly #checkSource: (name: string, source: PackSource) => SourceCheck;

  constructor(o: ConfigRequestsOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
    this.#checkSource =
      o.checkPackSource ??
      ((name, source) => checkPackSource(name, source, { limits: sourceLimits(homedir(), o.paths.home) }));
  }

  /** `show`: the file as it is, and the places a request may change. */
  show(target: ConfigTarget): { ok: boolean; text: string } {
    const name = FILE_NAME[target];
    let text: string | undefined;
    try {
      text = readText(this.#o.files[target]);
    } catch (err) {
      return { ok: false, text: `${name} can't be read: ${(err as Error).message}` };
    }
    const body =
      text === undefined
        ? `${name} doesn't exist yet: every setting has its default.`
        : text.length <= SHOW_MAX_CHARS
          ? text
          : `${text.slice(0, SHOW_MAX_CHARS)}\n… cut at ${SHOW_MAX_CHARS} characters of ${text.length}.`;
    return {
      ok: true,
      text: [
        `${name}:`,
        "```yaml",
        body.trimEnd(),
        "```",
        `What a \`change\` may touch in ${name} (everything else is the owner's own edit):`,
        ...changeableLines(target).map((l) => `- ${l}`),
      ].join("\n"),
    };
  }

  /** The guard's look before any card: why this change isn't asked, or its pinned input and card. */
  plan(i: ConfigRequestInput): { ok: true; plan: ConfigPlan } | Refusal {
    if (i.action !== "change") return { ok: false, reason: "`show` asks nothing" };
    const blocked = this.#o.blocked?.();
    if (blocked) return { ok: false, reason: blocked };
    const c = this.#compute(i.file, i.ops ?? []);
    if (!c.ok) return c;
    return this.#card(i.file, i.ops ?? [], c);
  }

  /**
   * Applies a change exactly as its card pinned it (the tap's caller checks the approval): the file still
   * the one the card was made from, the same bytes after. Records it, writes it, and asks for the restart.
   */
  run(
    i: ConfigRequestInput,
    who: { approvalId: string; sessionId: string },
  ): { ok: boolean; changed: boolean; text: string } {
    const name = FILE_NAME[i.file];
    const no = (why: string) => ({
      ok: false,
      changed: false,
      text: `Not applied: ${why.replace(/\.+$/, "")}. Nothing changed; ask again for a new card.`,
    });
    if (i.action !== "change" || !i.pinned) return no("this request isn't the one its card showed");
    const blocked = this.#o.blocked?.();
    if (blocked) return no(blocked);
    const file = this.#o.files[i.file];
    let current: string | undefined;
    try {
      current = readText(file);
    } catch (err) {
      return no(`${name} can't be read: ${(err as Error).message}`);
    }
    if (sha256(current ?? "") !== i.pinned.base) return no(`${name} changed since the card was made`);
    const c = this.#compute(i.file, i.ops ?? []);
    if (!c.ok) return no(c.reason);
    if (sha256(c.text ?? "") !== i.pinned.base) return no(`${name} changed since the card was made`);
    if (sha256(c.after) !== i.pinned.after) return no("the change no longer gives what the card showed");
    const now = this.#now();
    let backup: string | null = null;
    if (c.text !== undefined) {
      try {
        backup = writeBackupBeside(file, c.text, c.mode, "request", now);
      } catch (err) {
        return no(`the backup couldn't be written: ${(err as Error).message}`);
      }
    }
    const record: ConfigChangeRecord = {
      id: newChangeId(now),
      target: i.file,
      file,
      backup,
      base: i.pinned.base,
      after: i.pinned.after,
      summary: opsPaths(i.file, i.ops ?? []).slice(0, 300),
      approvalId: who.approvalId,
      sessionId: who.sessionId,
      appliedAt: now.toISOString(),
      state: "applied",
    };
    const recordFile = changeRecordFile(this.#o.paths.personaDir);
    try {
      writeChangeRecord(recordFile, record);
    } catch (err) {
      return no(`the change's record couldn't be written: ${(err as Error).message}`);
    }
    try {
      writeFileAtomic(file, c.after, c.mode, { beforeRename: unchangedSince(file, c.stamp) });
    } catch (err) {
      clearChangeRecord(recordFile);
      return no((err as Error).message);
    }
    let back: string | undefined;
    try {
      back = readText(file);
    } catch {
      back = undefined;
    }
    if (back !== c.after) {
      // Not what was meant: the file goes back as it was (none, when there was none).
      try {
        if (c.text === undefined) unlinkSync(file);
        else writeFileAtomic(file, c.text, c.mode);
      } catch {}
      clearChangeRecord(recordFile);
      return no(`${name} read back differently: the old file was put back`);
    }
    this.#o.restart(record);
    return {
      ok: true,
      changed: true,
      text: `Applied to ${name}${backup ? ` (the old file is backed up as ${basename(backup)})` : ""}. FUSHI restarts in about ${RESTART_DELAY_S} s to load it, then runs it on trial: once FUSHI is back and connected for a minute it holds; if it doesn't come back healthy within 3 minutes, the old file goes back on its own and the owner gets a DM.`,
    };
  }

  /** The operations applied to the file in memory, checked as the loader checks it. */
  #compute(target: ConfigTarget, ops: readonly ConfigOp[]): ({ ok: true } & Computed) | Refusal {
    const name = FILE_NAME[target];
    const file = this.#o.files[target];
    if (ops.length === 0) return { ok: false, reason: "name at least one operation" };
    let text: string | undefined;
    let mode = 0o600;
    const stamp = stampOf(file);
    try {
      text = readText(file);
      if (text !== undefined) mode = statMode(file);
    } catch (err) {
      return { ok: false, reason: `${name} can't be read: ${(err as Error).message}` };
    }
    const doc = parseDocument(text ?? "");
    if (doc.errors.length > 0)
      return { ok: false, reason: `${name} doesn't parse now: the owner fixes it first` };
    if (doc.contents === null) (doc as { contents: unknown }).contents = doc.createNode({});
    if (!isMap(doc.contents)) return { ok: false, reason: `${name} isn't a mapping` };
    const beforeRaw = (doc.toJS() ?? {}) as unknown;
    const schema = target === "config" ? PersonaConfig : RepoRegistry;
    const was = schema.safeParse(beforeRaw);
    if (!was.success) return { ok: false, reason: `${name} is invalid now: the owner fixes it first` };
    for (const [n, op] of ops.entries()) {
      const why = applyOp(target, doc, op);
      if (why) return { ok: false, reason: `operation ${n + 1} (\`${showPath(target, op.path)}\`): ${why}` };
    }
    const after = doc.toString();
    if (after.length > MAX_FILE_CHARS)
      return { ok: false, reason: `${name} would be over ${MAX_FILE_CHARS} characters` };
    let afterRaw: unknown;
    try {
      afterRaw = parse(after) ?? {};
    } catch (err) {
      return { ok: false, reason: `the result doesn't parse: ${(err as Error).message}` };
    }
    if (isDeepStrictEqual(afterRaw, beforeRaw))
      return { ok: false, reason: `nothing to change: ${name} already says so` };
    // Effects, not only the operations' paths: everything that changed must be under a place an operation
    // named (a YAML alias shares one node between places).
    for (const p of changedPaths(target, beforeRaw, afterRaw, []))
      if (!covered(target, p, ops))
        return {
          ok: false,
          reason: `the change would also change ${showPath(target, p)}, which no operation names (the file shares it through a YAML alias): the owner edits that`,
        };
    if (target === "config") {
      const problem = versionProblem(afterRaw, CONFIG_FILE);
      if (problem) return { ok: false, reason: problem };
    }
    const parsed = schema.safeParse(afterRaw);
    if (!parsed.success) return { ok: false, reason: `${name} wouldn't load: ${issueLine(parsed.error)}` };
    let sources: CheckedSource[] = [];
    if (target === "config") {
      const r = configProblem(was.data as PersonaConfig, parsed.data as PersonaConfig, this.#checkSource);
      if (typeof r === "string") return { ok: false, reason: r };
      sources = r;
    } else {
      const why = this.#reposProblem(was.data as RepoRegistry, parsed.data as RepoRegistry);
      if (why) return { ok: false, reason: why };
    }
    return {
      ok: true,
      text,
      mode,
      stamp,
      after,
      beforeRaw,
      afterRaw,
      beforeParsed: was.data,
      afterParsed: parsed.data,
      sources,
    };
  }

  /** repos.yaml after the change: each entry resolves; setup steps FUSHI writes are plain programs. */
  #reposProblem(before: RepoRegistry, after: RepoRegistry): string | undefined {
    for (const r of after.repos) {
      try {
        resolveRepo(r, this.#o.paths);
      } catch (err) {
        if (err instanceof ConfigError) return `repos.yaml wouldn't load: ${err.message}`;
        throw err;
      }
    }
    for (const r of after.repos) {
      const was = before.repos.find((b) => b.id === r.id);
      // A repo with a step that runs install scripts is the owner's in what that step runs against.
      if (was?.setup?.some((s) => s.scripts === "on"))
        for (const k of ["remote", "defaultBranch", "checkout", "gitDir"] as const)
          if (r[k] !== was[k])
            return `repo ${r.id} runs a setup step with dependency install scripts on: its \`${k}\` is the owner's own edit, at the terminal`;
      for (const step of r.setup ?? []) {
        const prior = was?.setup?.find((s) => s.name === step.name);
        if (prior && isDeepStrictEqual(prior, step)) continue;
        if (step.scripts === "on")
          return `repo ${r.id} setup step ${step.name}: a step with dependency install scripts on (\`scripts: on\`) is the owner's own, at the terminal`;
        const bad = setupCommandProblem(step.command, step.kind);
        if (bad) return `repo ${r.id} setup step ${step.name}: ${bad}`;
      }
    }
    return undefined;
  }

  #card(
    target: ConfigTarget,
    ops: readonly ConfigOp[],
    c: Computed,
  ): { ok: true; plan: ConfigPlan } | Refusal {
    const name = FILE_NAME[target];
    const widens =
      target === "config"
        ? configWidens(c.beforeParsed as PersonaConfig, c.afterParsed as PersonaConfig)
        : reposWidens(
            c.beforeParsed as RepoRegistry,
            c.afterParsed as RepoRegistry,
            `${this.#o.paths.persona}/`,
          );
    const diff = diffLines(target, c.beforeRaw, c.afterRaw);
    const summary = `${name}: ${opsPaths(target, ops)}`.slice(0, 300);
    const notes = target === "repos" ? (this.#o.reposNotes?.(c.afterParsed as RepoRegistry) ?? []) : [];
    // What each pack source it adds or changes holds now, as fushid checked it.
    const checked = c.sources.map(({ name: pack, source, check }) =>
      check.state === "holds"
        ? `- Pack source \`${pack}\`: the ${sourceWhere(source)}${check.commit ? ` at ${check.commit.slice(0, 12)}` : ""} held pack \`${pack}\` ${check.version} (its pack.yaml) when this card was made. What it holds at an install, tool by tool and file by file, is on that install's own card.`
        : `- Pack source \`${pack}\`: not checked yet: ${check.reason}.`,
    );
    const detail = [
      summary,
      ...(widens.length > 0 ? ["**Widens access:**", ...widens.map((w) => `- ⚠ ${w}`)] : []),
      ...(checked.length > 0 ? ["**Checked by FUSHI:**", ...checked] : []),
      "**The change:**",
      "```",
      ...diff,
      "```",
    ].join("\n");
    // A card is shown whole or not at all: no line cut, no card cut.
    const long = diff.find((l) => l.length > DIFF_LINE_MAX);
    if (long)
      return {
        ok: false,
        reason: `a value is too long to show whole on the card (${long.slice(2, long.indexOf(":"))}: over ${DIFF_LINE_MAX} characters on one line): the owner edits that`,
      };
    if (widens.length > WIDEN_MAX_LINES || diff.length > DIFF_MAX_LINES || detail.length > DETAIL_MAX_CHARS)
      return {
        ok: false,
        reason: `the card would be too long to show whole (${widens.length} warnings, ${diff.length} changed lines, ${detail.length} characters; at most ${WIDEN_MAX_LINES}, ${DIFF_MAX_LINES} and ${DETAIL_MAX_CHARS}): split it into smaller requests`,
      };
    return {
      ok: true,
      plan: {
        input: {
          action: "change",
          file: target,
          ops: ops.map((o) => ({
            op: o.op,
            path: [...o.path],
            ...(o.op === "unset" ? {} : { value: o.value }),
          })),
          pinned: { base: sha256(c.text ?? ""), after: sha256(c.after) },
        },
        shown: {
          kind: "config_request",
          title: `Change ${name}?${widens.length > 0 ? " It widens what FUSHI can do" : ""}`,
          summary,
          detail,
          run: "Apply",
        },
        reasons: [
          `${name} is backed up beside it first; the change is audited by its key paths only.`,
          `FUSHI restarts about ${RESTART_DELAY_S} s after your tap to load it, and runs it on trial: if FUSHI isn't back and connected within 3 minutes, the old file goes back on its own and you get a DM.`,
          ...notes.map((n) => n.replace(/[`<>]/g, "'").slice(0, 300)),
        ],
      },
    };
  }
}

/** The mode the file has (a write keeps it); 0600 for a new one. */
function statMode(file: string): number {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return 0o600;
  }
}

/**
 * config.yaml after the change: a skill source FUSHI writes is a remote git fetches safely; a pack source is
 * no bundled pack's, and each one the change adds or changes holds the pack now (`check`: a folder only the
 * owner writes, there, its pack.yaml naming the pack; the install checks it all again at each card). Why
 * not, or the sources as checked.
 */
function configProblem(
  before: PersonaConfig,
  after: PersonaConfig,
  check: (name: string, source: PackSource) => SourceCheck,
): string | CheckedSource[] {
  const checked: CheckedSource[] = [];
  for (const [name, src] of Object.entries(after.packSources)) {
    if (BUNDLED_PACKS.has(name)) return `pack ${name} is bundled with FUSHI: it has no source`;
    if ("source" in src && !(src.source in after.skills.sources))
      return `pack source ${name}: \`${src.source}\` isn't one of skills.sources`;
    if (isDeepStrictEqual(before.packSources[name], src)) continue;
    const r = check(name, src);
    if (r.state === "problem") return `pack source ${name}: ${r.reason}`;
    checked.push({ name, source: src, check: r });
  }
  for (const [id, s] of Object.entries(after.skills.sources)) {
    if (before.skills.sources[id]?.git === s.git) continue;
    const why = remoteProblem(s.git);
    if (why) return `skills source ${id}: ${why}`;
  }
  return checked;
}

/** One setup command FUSHI may write: its program, its words, and the flags it may add. */
interface SetupForm {
  program: string;
  /** The words after the program, exactly (`["ci"]`, `["mod", "download"]`). */
  words: readonly string[];
  /** Flags it may carry, exactly as written. */
  flags?: readonly string[];
  /** What follows the words and flags: none, one or more names (targets, scripts, packages), or a file. */
  rest?: "names" | "packages" | "script" | "requirements";
}

const NODE_INSTALL_FLAGS = [
  "--frozen-lockfile",
  "--immutable",
  "--prefer-offline",
  "--offline",
  "--no-audit",
  "--no-fund",
  "--silent",
  "--quiet",
  "--ignore-scripts",
  "--production",
  "--prod",
];

/**
 * The setup commands FUSHI writes (owner decision 2026-12-03): an install step is a package manager's
 * install of what the repo's own lockfile or requirements name; a build step runs a build tool on the
 * repo's own targets, packages or scripts. Every flag that changes what runs is left out. Any other setup
 * step is the owner's own, at the terminal.
 */
export const SETUP_FORMS: Readonly<Record<"install" | "build", readonly SetupForm[]>> = {
  install: [
    { program: "npm", words: ["ci"], flags: NODE_INSTALL_FLAGS },
    { program: "npm", words: ["install"], flags: NODE_INSTALL_FLAGS },
    { program: "pnpm", words: ["install"], flags: NODE_INSTALL_FLAGS },
    { program: "yarn", words: ["install"], flags: NODE_INSTALL_FLAGS },
    { program: "bun", words: ["install"], flags: NODE_INSTALL_FLAGS },
    { program: "go", words: ["mod", "download"] },
    { program: "pip", words: ["install"], flags: ["--require-hashes", "--no-deps"], rest: "requirements" },
    { program: "pip3", words: ["install"], flags: ["--require-hashes", "--no-deps"], rest: "requirements" },
    { program: "uv", words: ["sync"], flags: ["--frozen", "--locked", "--offline", "--no-dev"] },
    { program: "cargo", words: ["fetch"], flags: ["--locked", "--offline"] },
    { program: "bundle", words: ["install"], flags: ["--frozen", "--local", "--quiet"] },
  ],
  build: [
    { program: "make", words: [], rest: "names" },
    { program: "go", words: ["build"], rest: "packages" },
    { program: "go", words: ["generate"], rest: "packages" },
    { program: "npm", words: ["run"], rest: "script" },
    { program: "pnpm", words: ["run"], rest: "script" },
    { program: "yarn", words: ["run"], rest: "script" },
    { program: "cargo", words: ["build"], flags: ["--release", "--locked", "--offline"] },
  ],
};

/** A make target, a script name: letters, digits, `.`, `_`, `-` and `:`, starting with a letter or digit. */
const NAME_WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** A Go package in the repo: `.`, `./…`, with `...` allowed at the end. */
const PACKAGE_WORD = /^\.(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?$/;
/** A file in the repo: relative, no `..`, not starting with `-`. */
const FILE_WORD = /^(?!-)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;

/**
 * Why a setup command FUSHI writes isn't one of `SETUP_FORMS`, or undefined: the program by its bare name,
 * then exactly its words, then only its flags, then its kind of rest (names, packages, one script or one
 * file). A bounded argv either way.
 */
export function setupCommandProblem(
  command: readonly string[],
  kind: "install" | "build",
): string | undefined {
  if (command.length > SETUP_MAX_ITEMS) return `a command of at most ${SETUP_MAX_ITEMS} items`;
  if (command.some((item) => item.length > SETUP_MAX_ITEM_CHARS))
    return `a command item of at most ${SETUP_MAX_ITEM_CHARS} characters`;
  const fits = (f: SetupForm): boolean => {
    if (command[0] !== f.program) return false;
    const words = command.slice(1, 1 + f.words.length);
    if (words.length !== f.words.length || words.some((w, i) => w !== f.words[i])) return false;
    const after = command.slice(1 + f.words.length);
    let i = 0;
    while (i < after.length && (f.flags ?? []).includes(after[i] as string)) i++;
    const rest = after.slice(i);
    switch (f.rest) {
      case undefined:
        return rest.length === 0;
      case "names":
        return rest.length >= 1 && rest.every((w) => NAME_WORD.test(w));
      case "packages":
        return rest.every((w) => PACKAGE_WORD.test(w));
      case "script":
        return rest.length === 1 && NAME_WORD.test(rest[0] as string);
      case "requirements":
        return rest.length === 2 && rest[0] === "-r" && FILE_WORD.test(rest[1] as string);
    }
    return false;
  };
  if (SETUP_FORMS[kind].some(fits)) return undefined;
  const forms = SETUP_FORMS[kind]
    .map((f) =>
      [
        f.program,
        ...f.words,
        ...(f.rest === "requirements"
          ? ["-r <file>"]
          : f.rest
            ? [`<${f.rest === "packages" ? "./pkg" : f.rest}>`]
            : []),
      ].join(" "),
    )
    .join(", ");
  return `not a ${kind} command FUSHI writes (${forms}, with their safe flags); any other setup step is the owner's own, at the terminal`;
}

/** `add to sessions.internalHosts; set voice.on`: key paths only, never a value. */
export function opsPaths(target: ConfigTarget, ops: readonly ConfigOp[]): string {
  const verb = { set: "set", unset: "remove", add: "add to", drop: "drop from" } as const;
  return ops.map((o) => `${verb[o.op]} ${showPath(target, o.path)}`).join("; ");
}

/**
 * Applies one operation to the document, or says why it can't. Places outside the allowlist, a new entry's
 * keys outside it, and an operation of the wrong shape for its place are refused.
 */
function applyOp(target: ConfigTarget, doc: Document, op: ConfigOp): string | undefined {
  const rule = ruleFor(target, op.path);
  const protectedWhy = `not something FUSHI changes: ${showPath(target, op.path)} is the owner's own edit, at the terminal`;
  if (!rule) return protectedWhy;
  const exact = rule.path.length === op.path.length;
  if (rule.as === "entry" && exact) {
    if (op.op === "set") return setEntry(target, doc, op.path, op.value);
    if (op.op === "unset") return unsetEntry(target, doc, op.path);
    return "an entry is added with `set` or removed with `unset`";
  }
  if (rule.as === "entry") return protectedWhy;
  if (!exact && rule.as === "list")
    return "a list changes whole (`set`, `unset`) or by one item (`add`, `drop`)";
  if (!exact && (op.op === "add" || op.op === "drop")) return "`add` and `drop` are for a list";
  if (exact && rule.as === "value" && (op.op === "add" || op.op === "drop"))
    return "`add` and `drop` are for a list";
  const where = docPath(target, doc, op.path);
  if (typeof where === "string") return where;
  // config.yaml's internal hosts while the file still has the old key: one host at a time, under that key.
  if (
    target === "config" &&
    op.path.join(".") === "sessions.internalHosts" &&
    doc.hasIn(["sessions", "companyHosts"])
  ) {
    if (op.op === "add") {
      if (typeof op.value !== "string") return "a host is a string";
      addInternalHost(doc, op.value);
      return undefined;
    }
    if (op.op === "drop") {
      dropItem(doc, ["sessions", "internalHosts"], op.value);
      dropItem(doc, ["sessions", "companyHosts"], op.value);
      return undefined;
    }
    return "the file still names the old `companyHosts`: add or drop one host at a time (the owner can run `fushi config migrate`)";
  }
  try {
    switch (op.op) {
      case "set":
        if (isDeepStrictEqual(js(doc.getIn(where)), op.value)) return undefined;
        doc.setIn(where, doc.createNode(op.value));
        return undefined;
      case "unset":
        if (doc.hasIn(where)) doc.deleteIn(where);
        return undefined;
      case "add":
        return addItem(doc, where, op.value);
      case "drop":
        return dropItem(doc, where, op.value);
    }
  } catch (err) {
    return `the file's shape there doesn't take it: ${(err as Error).message.slice(0, 120)}`;
  }
  return undefined;
}

/** A YAML node's value as plain JSON (a scalar as it is). */
export function js(node: unknown): unknown {
  return node !== null && typeof node === "object" && "toJSON" in node
    ? (node as { toJSON(): unknown }).toJSON()
    : node;
}

/** Where a key path is in the document: in repos.yaml `repos.<id>` is the entry with that ID. */
function docPath(
  target: ConfigTarget,
  doc: Document,
  path: readonly string[],
): Array<string | number> | string {
  if (target !== "repos" || path[0] !== "repos" || path.length < 2) return [...path];
  const i = repoIndex(doc, path[1] as string);
  if (i < 0) return `there's no repo ${path[1]} in repos.yaml`;
  return ["repos", i, ...path.slice(2)];
}

function repoIndex(doc: Document, id: string): number {
  const list = doc.get("repos", true);
  return isSeq(list) ? list.items.findIndex((it) => isMap(it) && it.get("id") === id) : -1;
}

/** Adds `value` to the list at `path` (made when missing; once: an item already there is left). */
export function addItem(
  doc: Document,
  path: ReadonlyArray<string | number>,
  value: unknown,
): string | undefined {
  const seq = doc.getIn(path, true);
  if (seq === undefined) {
    doc.setIn(path, doc.createNode([value]));
    return undefined;
  }
  if (!isSeq(seq)) return "not a list";
  if ((seq.toJSON() as unknown[]).some((x) => isDeepStrictEqual(x, value))) return undefined;
  seq.add(doc.createNode(value));
  return undefined;
}

/** Drops every item equal to `value` from the list at `path` (none there: nothing). */
export function dropItem(
  doc: Document,
  path: ReadonlyArray<string | number>,
  value: unknown,
): string | undefined {
  const seq = doc.getIn(path, true);
  if (seq === undefined) return undefined;
  if (!isSeq(seq)) return "not a list";
  seq.items = seq.items.filter((it) => !isDeepStrictEqual(js(it), value));
  return undefined;
}

/**
 * A new entry: each of its keys a place of its own; it must not exist yet (its fields change one by one).
 * A new repo is owner-only (`groupRead: false`) unless the request says otherwise.
 */
function setEntry(
  target: ConfigTarget,
  doc: Document,
  path: readonly string[],
  value: unknown,
): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "a new entry is a mapping";
  const id = path[path.length - 1] as string;
  const fields = { ...(value as Record<string, unknown>) };
  if (target === "repos") {
    if ("id" in fields && fields.id !== id) return `the entry's \`id\` must be ${id}`;
    delete fields.id;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
      return "a repo ID: lowercase letters, digits, `.`, `_` and `-`";
    if (!("groupRead" in fields)) fields.groupRead = false;
  }
  for (const k of Object.keys(fields)) {
    const r = ruleFor(target, [...path, k]);
    if (!r || r.path.length !== path.length + 1 || r.as === "entry")
      return `not something FUSHI sets: ${showPath(target, [...path, k])} is the owner's own edit, at the terminal`;
  }
  if (target === "repos") {
    if (repoIndex(doc, id) >= 0) return `repo ${id} exists already: change its fields one by one`;
    const list = doc.get("repos", true);
    if (isSeq(list)) list.add(doc.createNode({ id, ...fields }));
    else doc.set("repos", doc.createNode([{ id, ...fields }]));
    return undefined;
  }
  if (doc.hasIn(path)) return `${showPath(target, path)} exists already: change its fields one by one`;
  doc.setIn(path, doc.createNode(fields));
  return undefined;
}

function unsetEntry(target: ConfigTarget, doc: Document, path: readonly string[]): string | undefined {
  if (target === "repos") {
    const i = repoIndex(doc, path[1] as string);
    if (i >= 0) doc.deleteIn(["repos", i]);
    return undefined;
  }
  if (doc.hasIn(path)) doc.deleteIn(path);
  return undefined;
}

function isPlain(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

/** A list of entries by their `key` (the repo list by ID): its path segment per entry. */
function entriesBy(l: unknown[], key: string): Map<string, unknown> | undefined {
  if (!l.every((x) => isPlain(x) && typeof x[key] === "string")) return undefined;
  return new Map(l.map((x) => [(x as Record<string, string>)[key] as string, x]));
}

/**
 * Every place the change touched, as key paths: the deepest differing map keys, a list as a whole (the
 * repo list by entry).
 */
function changedPaths(target: ConfigTarget, a: unknown, b: unknown, path: string[]): string[][] {
  return changedKeyPaths(a, b, path, target === "repos" ? { list: "repos", key: "id" } : undefined);
}

/**
 * Every place a change touched, as key paths: the deepest differing map keys, a list as a whole; the
 * top-level list `keyed.list` entry by entry, each by its `keyed.key` (repos.yaml's `repos` by `id`, a
 * tools.yaml's `tools` by `name`) when every entry has one.
 */
export function changedKeyPaths(
  a: unknown,
  b: unknown,
  path: string[],
  keyed?: { list: string; key: string },
): string[][] {
  if (isDeepStrictEqual(a, b)) return [];
  if (isPlain(a) && isPlain(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      changedKeyPaths(a[k], b[k], [...path, k], keyed),
    );
  if (keyed && path.join(".") === keyed.list && Array.isArray(a) && Array.isArray(b)) {
    const ma = entriesBy(a, keyed.key);
    const mb = entriesBy(b, keyed.key);
    if (ma && mb)
      return [...new Set([...ma.keys(), ...mb.keys()])].flatMap((id) =>
        changedKeyPaths(ma.get(id), mb.get(id), [keyed.list, id], keyed),
      );
  }
  return [path];
}

/** A changed place lies under (or holds) a place an operation named. */
function covered(target: ConfigTarget, p: readonly string[], ops: readonly ConfigOp[]): boolean {
  return ops.some(
    (o) =>
      startsWith(p, o.path) ||
      startsWith(o.path, p) ||
      // An internal host added while the file keeps the old key lands under it.
      (target === "config" &&
        o.path.join(".") === "sessions.internalHosts" &&
        p.join(".") === "sessions.companyHosts"),
  );
}

/** One line of the card's change, at most: longer, the request is refused rather than the line cut. */
export const DIFF_LINE_MAX = 400;

/**
 * The change, line by line, by key path: `+ path: value` added, `- path: value` removed, `~ path: old →
 * new` changed. A new or removed map goes key by key, a list of maps item by item (the repo list by ID, a
 * setup list by step name), a list of plain values whole; between two lists of plain values, item by item.
 * Values are never cut: the card refuses a line over DIFF_LINE_MAX.
 */
export function diffLines(target: ConfigTarget, before: unknown, after: unknown): string[] {
  const out: string[] = [];
  const v = (x: unknown) => JSON.stringify(x) ?? "null";
  const label = (path: string[]) => showPath(target, path) || "(the file)";
  const itemPath = (path: string[], item: unknown, i: number): string[] => {
    const key = keyOf(path);
    const id = key && isPlain(item) && typeof item[key] === "string" ? (item[key] as string) : `${i}`;
    return path.join(".") === "repos" ? ["repos", id] : [...path, id];
  };
  // A whole value added or removed.
  const whole = (sign: "+" | "-", x: unknown, path: string[]): void => {
    if (isPlain(x)) {
      const keys = Object.keys(x);
      if (keys.length === 0) out.push(`${sign} ${label(path)}: {}`);
      for (const k of keys) whole(sign, x[k], [...path, k]);
      return;
    }
    if (Array.isArray(x) && x.some((i) => i !== null && typeof i === "object")) {
      for (const [i, item] of x.entries()) whole(sign, item, itemPath(path, item, i));
      return;
    }
    out.push(`${sign} ${label(path)}: ${v(x)}`);
  };
  const walk = (a: unknown, b: unknown, path: string[]): void => {
    if (isDeepStrictEqual(a, b)) return;
    if (a === undefined) {
      whole("+", b, path);
      return;
    }
    if (b === undefined) {
      whole("-", a, path);
      return;
    }
    if (isPlain(a) && isPlain(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], [...path, k]);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const key = keyOf(path);
      if (key && [...a, ...b].every((x) => isPlain(x) && typeof x[key] === "string")) {
        const byKey = (l: unknown[]) =>
          new Map(l.map((x, i) => [(x as Record<string, string>)[key] as string, { x, i }]));
        const ma = byKey(a);
        const mb = byKey(b);
        for (const k of new Set([...ma.keys(), ...mb.keys()])) {
          const ia = ma.get(k);
          const ib = mb.get(k);
          walk(ia?.x, ib?.x, itemPath(path, ia?.x ?? ib?.x, ia?.i ?? ib?.i ?? 0));
        }
        return;
      }
      if ([...a, ...b].every((x) => x === null || typeof x !== "object")) {
        for (const x of b) if (!a.some((y) => isDeepStrictEqual(x, y))) out.push(`+ ${label(path)}: ${v(x)}`);
        for (const x of a) if (!b.some((y) => isDeepStrictEqual(x, y))) out.push(`- ${label(path)}: ${v(x)}`);
        return;
      }
    }
    out.push(`~ ${label(path)}: ${v(a)} → ${v(b)}`);
  };
  walk(before, after, []);
  return out;
}

function keyOf(path: readonly string[]): "id" | "name" | "path" | undefined {
  if (path.join(".") === "repos") return "id";
  if (path[path.length - 1] === "setup") return "name";
  if (path.join(".") === "logins") return "id";
  if (path[path.length - 1] === "knowledge") return "path";
  return undefined;
}

const added = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  (b ?? []).filter((x) => !(a ?? []).includes(x));

/** config.yaml changes that widen what FUSHI can do or reach, in the owner's words. */
export function configWidens(a: PersonaConfig, b: PersonaConfig): string[] {
  const out: string[] = [];
  for (const [name, src] of Object.entries(b.packSources)) {
    if (isDeepStrictEqual(a.packSources[name], src)) continue;
    out.push(
      `Lets FUSHI install pack \`${name}\` from ${"dir" in src ? `your folder \`${src.dir}\` (whatever lands there, a \`git pull\` of other people's commits included, is what a card offers)` : `\`${src.path}\` in skills source \`${src.source}\` (at the commit the lock pins)`}, each time on your tap of a card that lists every tool it adds, changes or removes field by field, its policy.yaml changes, and every file it adds, changes or removes with its size, with the text changes that fit and a warning for any content it doesn't show.`,
    );
  }
  for (const p of added(a.packs, b.packs)) out.push(`Loads pack \`${p}\`: its tools become FUSHI's.`);
  for (const [id, s] of Object.entries(b.skills.sources)) {
    const was = a.skills.sources[id];
    if (!was || was.git !== s.git || was.ref !== s.ref)
      out.push(`Fetches skills and tool scripts from \`${s.git}\` (\`${s.ref}\`), as source \`${id}\`.`);
  }
  for (const h of added(a.sessions.internalHosts, b.sessions.internalHosts))
    out.push(`Owner and coding sessions may reach \`${h}\` (where a private host pattern covers it).`);
  for (const h of added(a.sessions.docHosts, b.sessions.docHosts))
    out.push(`Coding sessions may read \`${h}\`.`);
  for (const h of added(a.sessions.publicDocHosts, b.sessions.publicDocHosts))
    out.push(`Sessions may read \`${h}\` without your tap.`);
  for (const h of added(a.sessions.hostKinds.private, b.sessions.hostKinds.private))
    out.push(`\`${h}\` counts as private: internal hosts it covers reach sandboxes.`);
  for (const h of added(b.sessions.hostKinds.multiTenant, a.sessions.hostKinds.multiTenant))
    out.push(`\`${h}\` is no longer denied in every sandbox as multi-tenant.`);
  for (const h of added(b.sessions.hostKinds.credentialed, a.sessions.hostKinds.credentialed))
    out.push(`\`${h}\` is no longer denied in every sandbox as a host that takes your login.`);
  for (const d of added(b.company.domains, a.company.domains))
    out.push(`The researcher may fetch from \`${d}\`.`);
  if (researchReadiness(b).offered && !researchReadiness(a).offered)
    out.push("Turns web research on for groups and conversations that read outside content.");
  if (b.evals.record && !a.evals.record)
    out.push("Turns eval recording back on (it overrides `/fushi evals off`).");
  return out;
}

/** repos.yaml changes that widen what FUSHI can do or reach, in the owner's words. */
export function reposWidens(a: RepoRegistry, b: RepoRegistry, defaultPrefix: string): string[] {
  const out: string[] = [];
  for (const r of b.repos) {
    const was = a.repos.find((x) => x.id === r.id);
    if (!was) out.push(`Registers repo \`${r.id}\` (${r.allow === "code" ? "for coding" : "read only"}).`);
    if (r.allow === "code" && was?.allow !== "code")
      out.push(
        `Gives FUSHI's coding sessions write access to \`${r.id}\`: they change its code in their own trees, and fushid pushes their \`${r.branchPrefix ?? defaultPrefix}\` branches${r.remote ? ` to \`${r.remote}\`` : ""}.`,
      );
    if (r.remote !== undefined && r.remote !== was?.remote)
      out.push(
        `FUSHI fetches \`${r.id}\` from${r.allow === "code" ? ", and pushes to," : ""} \`${r.remote}\`.`,
      );
    if (r.checkout !== undefined && r.checkout !== was?.checkout)
      out.push(`\`${r.id}\` seeds its clone from your folder \`${r.checkout}\`.`);
    if (r.gitDir !== undefined && r.gitDir !== was?.gitDir)
      out.push(`\`${r.id}\` reads git data from your folder \`${r.gitDir}\`.`);
    if (was && r.defaultBranch !== was.defaultBranch)
      out.push(`\`${r.id}\`'s code tools and coding sessions start from branch \`${r.defaultBranch}\`.`);
    if (was && r.branchPrefix !== was.branchPrefix)
      out.push(
        `\`${r.id}\`'s coding branches, which fushid pushes, are named \`${r.branchPrefix ?? defaultPrefix}…\`.`,
      );
    if (r.skillsDir !== undefined && r.skillsDir !== was?.skillsDir)
      out.push(`\`${r.id}\`'s coding sessions load skills from its folder \`${r.skillsDir}\`.`);
    if (r.groupRead && !(was?.groupRead ?? false)) out.push(`Group sessions may read \`${r.id}\`'s code.`);
    const safe = (l: RepoRegistry["repos"][number]["knowledge"]) =>
      (l ?? []).flatMap((k) => (typeof k === "object" && k.class === "group-safe" ? [k.path] : []));
    for (const p of added(safe(was?.knowledge), safe(r.knowledge)))
      out.push(`Every allowlisted group may read \`${r.id}/${p}\`.`);
    for (const h of added(was?.hosts, r.hosts)) out.push(`\`${r.id}\`'s coding sessions may reach \`${h}\`.`);
    for (const w of added(was?.writable, r.writable))
      out.push(`\`${r.id}\`'s coding sessions may write \`${w}\`.`);
    for (const w of added(was?.readable, r.readable))
      out.push(`\`${r.id}\`'s coding sessions may read \`${w}\`.`);
    // Owner decision 2026-12-20: said plainly, whatever else the change does; all of them when the repo
    // turns to coding with checks it had already.
    const becameCode = r.allow === "code" && was?.allow !== "code";
    const changedChecks = Object.entries(r.checks ?? {}).filter(
      ([name, spec]) => becameCode || !isDeepStrictEqual(was?.checks?.[name], spec),
    );
    if (changedChecks.length > 0) {
      const names = changedChecks.map(([n]) => `\`${n}\``).join(", ");
      out.push(
        r.readsHome === true
          ? `Adds or updates \`checks\` on \`${r.id}\` (${names}); \`run_checks\` stays disabled while \`readsHome: true\` is set (every push still waits for your card).`
          : `\`${r.id}\`'s coding sessions can run these checks through \`run_checks\` without marking the session: ${names}. Tests the session writes run inside the check sandbox and can print anything it reads (the worktree, other fetched branches in FUSHI's clone via alternates, \`readable\`/\`writable\` folders, setup caches, packs) or reaches (the repo's allowed private \`hosts\` and session card-approved hosts); that output counts as clean so pushes stay card-free.`,
      );
    }
    for (const s of r.setup ?? []) {
      const prior = was?.setup?.find((x) => x.name === s.name);
      if (prior && isDeepStrictEqual(prior, s)) continue;
      out.push(
        `Runs \`${JSON.stringify(s.command)}\` before each \`${r.id}\` coding session, outside its sandbox (${s.kind === "install" ? `install: through the host proxy to ${s.hosts.length > 0 ? s.hosts.map((h) => `\`${h}\``).join(", ") : "no host"}` : "build: no network"}).`,
      );
    }
    if (r.commitAs && !isDeepStrictEqual(r.commitAs, was?.commitAs))
      out.push(`\`${r.id}\`'s commits carry \`${r.commitAs.email}\`.`);
  }
  return out;
}
