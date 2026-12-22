// FUSHI installing or updating a pack for the owner (owner decision 2026-12-03, walkthrough
// config-requests.md §3): what an owner DM session's `pack_request` shows and asks for. A pack comes only
// from the source config.yaml registers for it (`packSources.<name>`: a folder on this machine, or a folder
// in a skills source at the commit the lock pins), never from a path the session names, and never a bundled
// pack.
//
// `show` says everything a session needs, so it never looks into a pack's folder itself (owner decision
// 2026-12-04): each installed pack with its version, folder, whether it loads and where FUSHI installed it
// from (a record each install writes into the pack's folder, `INSTALLED_FROM`); each registered source with
// what it holds now (./source-dir.ts `checkPackSource`) against the installed files; and for a pack with no
// source, the exact `config_request` change that registers one.
//
// `install` is planned read-only first. The source folder must be one only the owner writes
// (./source-dir.ts). Its files are read as the loader reads a pack (regular files, dot-files left out, each
// lstat-ed and the totals bounded before any read), copied to a scratch folder, and loaded by fushid's own
// loader in the live load, the real packs and bundled folders behind every check: what the real load would
// refuse (a tool name, role or skill another pack has, a command naming a path in a pack) is refused before
// any card, and so is a version that would make another pack refuse, the installed version already, or one
// too big.
//
// The card lists every tool the version adds, changes or removes, field by field (its description, each
// argument, each command item, hosts, who can use it, writable folders, the identity flags in its command,
// data class, environment, role, passthrough, every other field, its taint setting), policy.yaml's changes
// entry by entry, skills and `pack.yaml`'s changes, and every file added, changed or removed with its size;
// the text files' changes as a diff within the card's limit, the rest marked "content not shown" with their
// line counts and a warning. What widens FUSHI or narrows its checks is a warning line. A clean taint pin on
// a tool whose manifest hash changes lapses, and the card says so: taint settings stay the owner's own edit.
// A card is shown whole or the request is refused; a version too big for that shows a summary that keeps
// every warning line and each tool's identity flags, environment and profiles, or is refused.
//
// The tap applies exactly what the card pinned: the source's files and the installed folder must still
// hash as they did. The new version is written to a staging folder beside the packs, checked, then swapped
// in by renames: the old folder to the pack's backups (the newest few kept, never the one the change record
// names), the staging folder into place, the packs' live reload held until the restart. A change record goes
// first (../config/trial.ts), and fushid restarts to run the new version on trial: if it doesn't come back
// healthy, the old folder goes back on its own (a swap cut off between its renames, too, at the next start).
//
// `change` (owner decision 2026-12-11; ./change.ts) is an install of the registered folder source with
// typed operations made on its tools.yaml (a tool by its name), policy.yaml or pack.yaml and the version
// bumped: planned the same way on those files, it shows one card, the edit as a diff of the source's files
// and then the install's own card. The tap checks the source, the installed folder and the result still hash
// as the card's, backs each edited file up (beside it as a dot-file every pack hash leaves out; for a source in
// a git checkout, in FUSHI's pack backups instead), records the change with them, writes the edit, and swaps
// the result in as an install's tap does; a swap that fails, or a trial that rolls back, undoes the edit
// (../config/trial.ts `undoSourceEdit`). The session never writes the source: fushid does, on the tap.
//
// A source folder inside a git work tree (owner decision 2026-12-12, ./commit.ts): every update FUSHI applies
// from it, a change or an install, is committed there once its trial holds: every pack file it installed that
// differs from HEAD, and the ones it removed, built from FUSHI's own installed copy. The card says so ("FUSHI
// will commit this in <repo>"), and names the files that already hold uncommitted changes of the owner's, which
// the commit takes in: the tap is the owner's consent. The tap records what to commit in the change record; a
// trial that fails commits nothing.
//
// A refusal tells the session only the kind of problem and the kind of file (owner decision 2026-12-04):
// `pack_request` keeps a session clean, and a source's text (a file's name, a key in policy.yaml, a YAML
// error's excerpt of a line, the loader's reason quoting any of them) is outside content. What exactly is
// wrong goes to the owner from fushid itself (`tellOwner`: a notice in the owner's DM, ./refusal-notice.ts),
// never through the session. The owner's own `/fushi fix` (2026-12-11, ../commands/fix.ts) plans and taps a
// `change` too, with no session (`ForOwner`): its answer goes to the owner alone, so a detail goes with it.
//
// A session's own draft (owner decision 2026-12-14, walkthrough §3.6 "Drafting a tool"): a `change`'s
// operations' own values are checked before the source is read (./draft.ts), and every problem goes back to
// the session by its key, never to the owner. When the loader still refuses a change, the source as it is is
// loaded too: if that loads, the problem is the change's and only the session hears it; if not, the owner's
// notice quotes the source as it is (`asIs`). `schema` gives the tool format (./tool-format.ts), and `help`
// runs a possible `like` tool's program's own help as fushid's probes run (`helpRunner`).
//
// A session adds a tool (owner decision 2026-12-11, walkthrough §3.6): `change`'s `add_tool`, a new tool
// `like` an existing tool of the pack (./change.ts writes it), planned as any change and then held to the
// rules for a session-written tool (./authored.ts) on the tool as loaded, before any card; a `change` that
// sets an existing tool's `command` or `args` is held to the command rules too. An add's card opens with what
// the tool does as whom, in fushid's words, is never a summary, and its button is Add.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parse, parseDocument } from "yaml";
import { z } from "zod";
import { redactor } from "../approvals/redact.ts";
import type { AuditEntry } from "../audit/index.ts";
import { canonicalJson } from "../canonical.ts";
import { stampOf } from "../config/load.ts";
import { type PersonaConfig, SOURCE_ID } from "../config/schema.ts";
import {
  type ConfigChangeRecord,
  changeRecordFile,
  clearChangeRecord,
  newChangeId,
  type SourceEdit,
  undoSourceEdit,
  writeChangeRecord,
} from "../config/trial.ts";
import { unchangedSince, writeBackupBeside, writeFileAtomic } from "../config/write.ts";
import { buildCall } from "../manifests/build.ts";
import { manifestHash, taintHash } from "../manifests/hash.ts";
import { type ProbeOptions, runProbe } from "../manifests/run.ts";
import {
  envClasses,
  envClassOf,
  isPackVersion,
  PACK_VERSION_MAX,
  ProgramSpec,
  programBase,
  TOOL_NAME,
  type ToolSpec,
} from "../manifests/schema.ts";
import { hostMatches, normaliseHost } from "../network/hosts.ts";
import type { RanTool } from "../risk/outside.ts";
import { insideFs, sameFsPath, tilde as tildeOf } from "../util/paths.ts";
import { fileStamp } from "../util/time.ts";
import { SUGGESTION_MAX_CHARS } from "../writers/inputs.ts";
import {
  addedToolProblem,
  changedToolProblem,
  identitiesOf,
  likeProblem,
  type ToolEntries,
} from "./authored.ts";
import {
  argLoosening,
  changedLines,
  cutAt,
  identityFlags,
  invisibleIn,
  leafDiff,
  PACK_LINE_MAX,
  policyChanges,
  programEnvNames,
  size,
  textDiff,
  textOf,
  toolLines,
  visible,
  visibleName,
  wrap,
} from "./card.ts";
import {
  type AddToolOp,
  declaredFields,
  editPack,
  gitCheckoutOf,
  type PackOp,
  packOpInput,
  packOpsPaths,
  readPackOps,
  type SourceFileEdit,
} from "./change.ts";
import {
  type CommitPreview,
  commitPreview,
  dirtyLine,
  type PackCommitPlan,
  type PackGit,
  repoName,
} from "./commit.ts";
import { fenceFor, HIDDEN, hidesArg, hideText, toolDefinition } from "./definition.ts";
import { draftProblems, draftRefusal } from "./draft.ts";
import {
  type BlockedObservation,
  formatObservedAt,
  isCleanOwnerOrigin,
  originWords,
  type SessionViewer,
  type ToolHealth,
} from "./health.ts";
import {
  BUNDLED_PACKS,
  filesHash,
  type LoadedPack,
  PACK_FAULTS,
  type PackFault,
  type PackLoad,
  packDirHash,
  packFaultOf,
  packFaultText,
  readBounded,
  readPackDir,
} from "./load.ts";
import { PolicyFile } from "./policy.ts";
import type { RefusalDetail } from "./refusal-notice.ts";
import {
  checkPackSource,
  type PackSource,
  packYamlTop,
  type SourceCheck,
  type SourceLimits,
  sourceDirPath,
  sourcePathProblem,
  sourceWhere,
} from "./source-dir.ts";
import type { SnapshotInfo } from "./sources.ts";
import { ranTool } from "./taint.ts";
import { toolFormatText } from "./tool-format.ts";

export { PACK_LINE_MAX, toolLines } from "./card.ts";
export type { PackSource } from "./source-dir.ts";

/** A source's pack, at most. */
export const MAX_PACK_FILES = 2_000;
export const MAX_PACK_BYTES = 20 * 1024 * 1024;
/** Old versions kept per pack. */
export const KEEP_PACK_BACKUPS = 3;
/**
 * The card: its text and its warning lines, at most (shown whole or refused, as config's; the approval
 * store keeps 8,000 characters of a card's text).
 */
export const PACK_DETAIL_MAX_CHARS = 7_500;
export const PACK_WIDEN_MAX_LINES = 30;
/** Seconds between the tap and the restart. */
export const PACK_RESTART_DELAY_S = 15;

const PACK_NAME = /^[a-z][a-z0-9-]{0,63}$/;
/** `show` lists at most this many folders of the packs folder. */
const SHOW_MAX_PACKS = 50;
/** `show` lists at most this many tools a `change` can edit. */
const SHOW_MAX_TOOLS = 100;

/**
 * fushid's record of where an installed version came from: a dot-file in the pack's folder, written into
 * the staging folder before the swap. The loader and every pack hash leave dot-files out, and a source's own
 * dot-files are never copied by an install; it moves with its folder (to the backups, back on a rollback), so
 * it always describes the files beside it. A pack put there by hand has none.
 *
 * A copy by hand can bring a record, though, and the files' hash is a plain sha256 anyone can compute: so
 * the record carries an HMAC under a key derived from the registry's own (`packRecordKey`), which no session,
 * and no pack author who only ships files, can read: installed pack tools can't either, since the runner's
 * sandbox denies them FUSHI's runtime home but its clones and source snapshots (src/core/manifests/run.ts
 * `homeReadDeny`). A record that doesn't verify (another machine's, a pack author's, edited) says nothing:
 * it reads as none.
 */
export const INSTALLED_FROM = ".installed-from.json";
const RECORD_MAC_LABEL = "fushi pack install record v1";

/**
 * The key an install record is signed with: derived (HKDF) from the registry's own secret key
 * (`daemon_state.fingerprint_key`), so it needs no new secret and can't be mistaken for that key's other use.
 */
export function packRecordKey(registryKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", registryKey, Buffer.alloc(0), RECORD_MAC_LABEL, 32));
}

/** A record's MAC: over its fields but `mac`, canonical. */
function recordMac(key: Buffer, body: Omit<InstalledFrom, "mac">): string {
  return createHmac("sha256", key).update(`${RECORD_MAC_LABEL}\0`).update(canonicalJson(body)).digest("hex");
}

/** A folder as config.yaml's `packSources.<name>.dir` takes it from FUSHI: one printable line, no markup. */
const RECORD_DIR = z
  .string()
  .min(2)
  .max(500)
  .regex(/^(?:~\/|\/)[\x20-\x7e]*$/)
  .refine((d) => !/[`<>]/.test(d) && !d.split("/").includes(".."));

const InstalledFrom = z
  .object({
    pack: z.string().regex(PACK_NAME),
    version: z.string().max(PACK_VERSION_MAX).refine(isPackVersion),
    /** The files' hash as installed (`filesHash`): a folder changed by hand since no longer matches. */
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    /**
     * The source as config.yaml registered it (held to `packSources`' rules, so a record copied in by hand
     * can't put other text in front of a session); a skills source's with the commit it was read at.
     */
    from: z.union([
      z.object({ dir: RECORD_DIR }).strict(),
      z
        .object({
          source: z.string().regex(SOURCE_ID),
          path: z
            .string()
            .max(200)
            .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/)
            .refine((q) => !q.split("/").some((x) => x === "." || x === "..")),
          commit: z.string().regex(/^[0-9a-f]{7,64}$/),
        })
        .strict(),
    ]),
    at: z.string().regex(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/),
    /** HMAC-SHA256 of the rest under `packRecordKey`: only this fushid writes one that verifies. */
    mac: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type InstalledFrom = z.infer<typeof InstalledFrom>;

/** A pack folder's install record, or undefined: none, or not one this fushid wrote (it doesn't verify). */
export function readInstalledFrom(packDir: string, key: Buffer): InstalledFrom | undefined {
  try {
    const buf = readBounded(join(packDir, INSTALLED_FROM), 4096);
    if (buf === undefined) return undefined;
    const r = InstalledFrom.safeParse(JSON.parse(buf.toString("utf8")));
    if (!r.success) return undefined;
    const { mac, ...body } = r.data;
    const want = Buffer.from(recordMac(key, body), "hex");
    return timingSafeEqual(want, Buffer.from(mac, "hex")) ? r.data : undefined;
  } catch {
    return undefined;
  }
}

export interface PackRequestInput {
  action: "show" | "install" | "change" | "diagnose" | "schema" | "help";
  pack?: string;
  /**
   * For `diagnose`: the loaded tool to look at; for `help`, the tool whose program's help to read; for `show`
   * with `pack` (owner decision 2026-12-14), the tool whose definition to read.
   */
  tool?: string;
  /** For `help` (owner decision 2026-12-14): the subcommand words before `--help`, plain words only. */
  words?: string[];
  /**
   * For `change` (owner decision 2026-12-11): the operations on the pack's files (./change.ts). Since the
   * pack editor (owner decision 2026-12-19, ./editor.ts) they are its own, on the card the owner approved, or
   * the owner's `/fushi fix`: a session's call that carries them is refused before any card.
   */
  ops?: PackOp[];
  /**
   * For a session's `change` (owner decision 2026-12-19): what it worked out the owner wants, which FUSHI's
   * pack editor reads as a suggestion, never as the owner's words.
   */
  suggestion?: string;
  /**
   * fushid's own, as the card showed them (ignored when sent): the files to install's hash and the installed
   * folder's; for `change`, also the source's before the edit.
   */
  pinned?: { candidate: string; installed: string; source?: string };
}

/** A word `help` puts before `--help`: a subcommand's plain word, never an option, a path or a file. */
export const HELP_WORD = /^[A-Za-z0-9+][A-Za-z0-9_.:+-]{0,39}$/;
/** `help`'s words, at most. */
export const HELP_WORDS_MAX = 6;

/** A request as fushid reads it, or why it isn't one. */
export function asPackRequest(input: Record<string, unknown>): PackRequestInput | { refused: string } {
  if (
    Object.keys(input).some(
      (k) =>
        k !== "action" &&
        k !== "pack" &&
        k !== "pinned" &&
        k !== "tool" &&
        k !== "ops" &&
        k !== "words" &&
        k !== "suggestion",
    )
  )
    return { refused: "only `action`, `pack`, `suggestion`, `ops`, `tool`, `words` and `pinned`" };
  if (input.suggestion !== undefined && input.action !== "change")
    return { refused: "`suggestion` is for `change`" };
  if (input.words !== undefined && input.action !== "help") return { refused: "`words` is for `help`" };
  if (input.action === "schema") {
    if (input.pack !== undefined || input.tool !== undefined || input.ops !== undefined)
      return { refused: "`schema` takes nothing else" };
    return { action: "schema" };
  }
  if (input.action === "show") {
    if (input.ops !== undefined) return { refused: "`show` takes no `ops`" };
    if (input.pack === undefined && input.tool === undefined) return { action: "show" };
    // One tool's definition (owner decision 2026-12-14): the pack and the tool, together.
    if (input.pack === undefined || input.tool === undefined)
      return {
        refused: "`show` takes `pack` and `tool` together (one tool's definition), or neither (the list)",
      };
    if (typeof input.pack !== "string" || !PACK_NAME.test(input.pack))
      return { refused: "`pack` is a pack name: lowercase letters, digits and dashes" };
    if (typeof input.tool !== "string" || !TOOL_NAME.test(input.tool))
      return { refused: "`tool` is a loaded tool's name, lower_snake_case" };
    return { action: "show", pack: input.pack, tool: input.tool };
  }
  if (input.action === "diagnose" || input.action === "help") {
    if (input.pack !== undefined || input.pinned !== undefined || input.ops !== undefined)
      return {
        refused:
          input.action === "help" ? "`help` takes only `tool` and `words`" : "`diagnose` takes only `tool`",
      };
    if (typeof input.tool !== "string" || !TOOL_NAME.test(input.tool))
      return { refused: "`tool` is a loaded tool's name, lower_snake_case" };
    if (input.action === "diagnose") return { action: "diagnose", tool: input.tool };
    const words = input.words ?? [];
    if (
      !Array.isArray(words) ||
      words.length > HELP_WORDS_MAX ||
      !words.every((w) => typeof w === "string" && HELP_WORD.test(w) && !w.includes(".."))
    )
      return {
        refused: `\`words\` is a list of at most ${HELP_WORDS_MAX} subcommand words (letters, digits and + _ . : -, not starting with -), such as ["docs", "+create"]`,
      };
    return { action: "help", tool: input.tool, words: [...(words as string[])] };
  }
  if (input.tool !== undefined) return { refused: "`tool` is for `show`, `diagnose` and `help`" };
  if (input.action !== "install" && input.action !== "change")
    return { refused: "`action` is show, schema, help, install, change or diagnose" };
  if (typeof input.pack !== "string" || !PACK_NAME.test(input.pack))
    return { refused: "`pack` is a pack name: lowercase letters, digits and dashes" };
  const p = input.pinned;
  const pinned =
    typeof p === "object" &&
    p !== null &&
    typeof (p as { candidate?: unknown }).candidate === "string" &&
    typeof (p as { installed?: unknown }).installed === "string"
      ? {
          candidate: (p as { candidate: string }).candidate,
          installed: (p as { installed: string }).installed,
          ...(input.action === "change" && typeof (p as { source?: unknown }).source === "string"
            ? { source: (p as { source: string }).source }
            : {}),
        }
      : undefined;
  if (input.action === "install") {
    if (input.ops !== undefined) return { refused: "`ops` is for `change`" };
    return { action: "install", pack: input.pack, ...(pinned ? { pinned } : {}) };
  }
  const sug = input.suggestion;
  if (
    sug !== undefined &&
    (typeof sug !== "string" || sug.trim() === "" || sug.length > SUGGESTION_MAX_CHARS)
  )
    return { refused: `\`suggestion\` is text, at most ${SUGGESTION_MAX_CHARS} characters` };
  const suggestion = typeof sug === "string" ? { suggestion: sug } : {};
  // A request for the pack editor (owner decision 2026-12-19): the pack, and the session's suggestion.
  if (input.ops === undefined)
    return { action: "change", pack: input.pack, ...suggestion, ...(pinned ? { pinned } : {}) };
  const ops = readPackOps(input.ops);
  if ("refused" in ops) return ops;
  return { action: "change", pack: input.pack, ops, ...suggestion, ...(pinned ? { pinned } : {}) };
}

/** The key an approved request is remembered by: its parsed input, canonical. */
export function packRequestKey(input: Record<string, unknown>): string {
  const r = asPackRequest(input);
  return `pack_request ${canonicalJson("refused" in r ? input : r)}`;
}

/** A pack card's text (the desk's publish card: src/core/approvals/store.ts `PublishShown`). */
export interface PackShown {
  kind: "pack_request";
  title: string;
  /** No value but the pack's name and versions: the guard's audit keeps it. */
  summary: string;
  detail: string;
  run: string;
}

export interface PackPlan {
  input:
    | { action: "install"; pack: string; pinned: { candidate: string; installed: string } }
    | {
        action: "change";
        pack: string;
        ops: PackOp[];
        pinned: { candidate: string; installed: string; source: string };
      };
  shown: PackShown;
  reasons: string[];
}

export interface PackRequestsOptions {
  /** `~/.fushi/packs`. */
  homeDir: string;
  /** The packs' backups: `<backupsDir>/<name>/<time>`. */
  backupsDir: string;
  /** The persona folder: where the change record goes. */
  personaDir: string;
  config: () => Pick<PersonaConfig, "packs" | "packSources" | "sessions" | "skills">;
  /** A skills source's snapshot at the lock's pin, or undefined. */
  snapshot: (sourceId: string) => SnapshotInfo | undefined;
  /**
   * The live load (the persona's packs, `name` added when it isn't listed, the live options, the real packs
   * and bundled folders) with pack `name` read from the folder `dir`: a scratch copy, or the installed one.
   */
  load: (name: string, dir: string) => PackLoad;
  /** The live load as it is now. */
  live: () => PackLoad;
  /** Where a source folder may not be (./source-dir.ts): read at each plan. */
  sourceLimits: () => SourceLimits;
  /**
   * The key install records are signed with (`packRecordKey`); undefined when it can't be had now (the
   * registry unreadable): records then read as none, and an install writes none.
   */
  recordKey: () => Buffer | undefined;
  /** The packs' live reload (the 15 s watch): held from the swap until the restart, resumed if it fails. */
  watch?: { pause: () => void; resume: () => void };
  /** Why no change can be made now (an upgrade, another change on trial), or undefined. */
  blocked?: () => string | undefined;
  /** After a version is swapped in: fushid restarts shortly, to run it on trial. */
  restart: (r: ConfigChangeRecord) => void;
  now?: () => Date;
  /** Scratch folders for a plan's load (default the system's temp folder). */
  tmpDir?: string;
  /** How long a refusal waits for the owner's notice to go out (default `TELL_WAIT_MS`). */
  tellWaitMs?: number;
  /**
   * Where a program a loaded tool runs resolves, as fushid's fingerprints record it (src/core/packs/
   * fingerprints.ts), or undefined: not fingerprinted. A session-written tool runs only such a program
   * (./authored.ts); without this, `add_tool` is always refused.
   */
  programPath?: (program: string) => string | undefined;
  /**
   * A refusal's detail for the owner (it quotes the source): fushid sends it to the owner itself, and
   * answers whether the owner has it. The session is told only the refusal's fixed words, then
   * `DETAIL_TO_OWNER` or, when the owner wasn't told, `DETAIL_NOT_SENT`.
   */
  tellOwner?: (r: RefusalDetail) => Promise<boolean> | boolean;
  /**
   * Tool health (./health.ts): each loaded tool's line for `show`, and `diagnose` (owner decision 2026-12-10).
   * Without it, `show` lists no health and `diagnose` is refused.
   */
  health?: Pick<ToolHealth, "lines" | "diagnose">;
  /**
   * git in a source folder's checkout (./commit.ts): the plan's read-only look at which files to commit hold
   * uncommitted changes. Without it the card can't say; the commit itself runs after the trial (compose.ts).
   */
  git?: PackGit;
  /**
   * Runs a program's help for `help` (owner decision 2026-12-14): `argv` (the tool's program, plain words,
   * `--help`) as fushid runs its own probes (src/core/manifests/run.ts `runProbe`): no network, no Keychain,
   * no credential file, writes only in a temp folder of its own; the basic environment only, with `set`, its
   * pack's fixed variables (never a secret's name or value). Never the tool's own `env` names: those may name
   * a credential on purpose, and a help that prints its defaults would hand its value to the session.
   * Without it, `help` is refused.
   */
  runHelp?: HelpRunner;
  /**
   * FUSHI's loaded secret values, read at each `show` of a tool's definition (owner decision 2026-12-14): a
   * string holding one is shown as `<hidden>` (./definition.ts). Without it, only credential-looking strings
   * and environment values no session reads are hidden. A failed self-check's output is hidden with them, too:
   * redacted for the owner's notice, written `<hidden>` for the session.
   */
  secrets?: () => Iterable<string>;
  /**
   * Runs a pack's self-check (owner decision 2026-12-18), its pack.yaml's `selfCheck`, on each candidate
   * version before its card. Without it, a version that declares one is refused: its check can't run.
   */
  selfCheck?: SelfCheckRunner;
  /** The audit log: each self-check run is a `pack.self_check` row. */
  audit?: { write: (e: AuditEntry) => unknown };
  log?: (line: string) => void;
}

/** How `help` runs a program's help (compose.ts wires `helpRunner`). */
export type HelpRunner = (
  argv: readonly string[],
  o: { set?: Readonly<Record<string, string>>; signal: AbortSignal },
) => Promise<HelpRun>;

/** A help run: its output, or why it didn't run. */
export type HelpRun =
  | { refused: string }
  | {
      exitCode: number | null;
      timedOut: boolean;
      /** Why it didn't start (the spawn's own words), if it didn't. */
      error?: string;
      stdout: string;
      stderr: string;
      truncated: boolean;
    };

/** A help run's time limit and capture. */
export const HELP_TIMEOUT_MS = 15_000;
export const HELP_CAPTURE = { bytes: 16_384, lines: 400 } as const;

/** What `helpRunner` needs from fushid: the homes, PATHs and secrets every probe runs with. */
export type HelpRunnerOptions = Omit<
  ProbeOptions,
  "timeoutMs" | "env" | "set" | "capture" | "signal" | "credentials" | "cwd"
>;

/**
 * `help`'s runner as fushid wires it: `runProbe` (no network, no Keychain, no credential file, writes only
 * in its own temp folder), with the basic environment only (no variable passed by name) and its pack's fixed
 * ones, a larger capture and a time limit of its own.
 */
export function helpRunner(o: HelpRunnerOptions): HelpRunner {
  return async (argv, h) => {
    const r = await runProbe(argv, {
      ...o,
      timeoutMs: HELP_TIMEOUT_MS,
      env: [],
      ...(h.set ? { set: h.set } : {}),
      capture: HELP_CAPTURE,
      signal: h.signal,
    });
    if ("refused" in r) return r;
    const ran = r.ran;
    const fromStdout = ran.stdout.text.trim() !== "";
    return {
      exitCode: ran.exitCode,
      timedOut: ran.timedOut,
      ...(ran.error !== undefined ? { error: ran.error } : {}),
      stdout: ran.stdout.text,
      stderr: ran.stderr.text,
      truncated: fromStdout ? ran.stdout.truncated : ran.stderr.truncated,
    };
  };
}

/**
 * How a pack's self-check runs (owner decision 2026-12-18; compose.ts wires `selfCheckRunner`): `argv` (the
 * pack.yaml's `selfCheck.command`) in `cwd`, a read-only copy of the candidate version, with `set`, the
 * candidate's fixed variables for that program, if any.
 */
export type SelfCheckRunner = (
  argv: readonly string[],
  o: { cwd: string; timeoutMs: number; set?: Readonly<Record<string, string>> },
) => Promise<SelfCheckRun>;

/** A self-check's run: its exit and the start of its output, or why it couldn't run in the sandbox. */
export type SelfCheckRun =
  | { refused: string }
  | {
      exitCode: number | null;
      timedOut: boolean;
      /** Why it didn't start (the spawn's own words), if it didn't. */
      error?: string;
      stdout: string;
      stderr: string;
    };

/** What a failed self-check's notice to the owner quotes of its output, at most: lines and characters. */
export const SELF_CHECK_EXCERPT = { lines: 20, chars: 2048 } as const;

/** The audit kind of a pack's self-check (decision `passed` or `failed`). */
export const SELF_CHECK_AUDIT_KIND = "pack.self_check";

/**
 * The self-check's runner as fushid wires it: `runProbe` with its working folder the candidate's copy, no
 * network, no Keychain, no credential file, writes only in its own temp folder (where the sandbox scopes
 * writes: macOS), the basic environment only with the candidate's fixed variables for its program, and a
 * capture of the excerpt's size from each of stdout and stderr.
 */
export function selfCheckRunner(o: HelpRunnerOptions): SelfCheckRunner {
  return async (argv, h) => {
    const r = await runProbe(argv, {
      ...o,
      timeoutMs: h.timeoutMs,
      env: [],
      ...(h.set ? { set: h.set } : {}),
      cwd: h.cwd,
      capture: { bytes: SELF_CHECK_EXCERPT.chars, lines: SELF_CHECK_EXCERPT.lines },
    });
    if ("refused" in r) return r;
    const ran = r.ran;
    return {
      exitCode: ran.exitCode,
      timedOut: ran.timedOut,
      ...(ran.error !== undefined ? { error: ran.error } : {}),
      stdout: ran.stdout.text,
      stderr: ran.stderr.text,
    };
  };
}

/**
 * A refusal: `reason`, the session's words (fixed text, the pack's name, versions and counts, FUSHI's own
 * folders); `detail`, when there is more, what exactly is wrong, quoting the source: the owner's only.
 * `kind` `fushi`: the failure is on FUSHI's side (its packs folder, its temp folder), not the source's.
 * `asIs`: a `change` refused because the source doesn't load as it is, before the change (owner decision
 * 2026-12-14): the owner's notice says the problem is the source's, not the conversation's draft.
 */
type Refusal = {
  ok: false;
  reason: string;
  detail?: string;
  kind?: "fushi";
  asIs?: true;
  /**
   * What a failed self-check printed, as the session may read it (owner decision 2026-12-19): its first lines,
   * hidden as a tool's definition hides (`hideText`), fenced. The session hears it after the line about the
   * owner's notice; the owner's notice has the detail, as before.
   */
  output?: string;
};

/**
 * `owner`: the owner's own command asked (`/fushi fix`, src/core/commands/fix.ts), not a session: a refusal's
 * detail goes into its answer, which only the owner reads, instead of a separate notice.
 */
export interface ForOwner {
  owner?: boolean;
  /**
   * The pack editor's own check of its draft (owner decision 2026-12-19, clean writers step 2, ./editor.ts):
   * a refusal's detail goes back to the editor, hidden as a tool's definition hides text, never to the owner;
   * and the card says the editor wrote the change, from what.
   */
  editor?: EditorMark;
}

/** A change the pack editor wrote: what its card says of where it came from, and what the editor never reads. */
export interface EditorMark {
  /** The chat session passed the editor a suggestion. */
  suggested: boolean;
  /**
   * The owner's words the editor worked from, and the suggestion it was given: the card shows them (each cut
   * at `EDITOR_WORDS_SHOWN`), so the owner compares the change with what they asked for (independent review
   * 2026-12-19). Absent: not shown.
   */
  owner?: readonly string[];
  suggestion?: string;
  /** That session had read outside content: the card says the change is based on an untrusted suggestion. */
  untrusted: boolean;
  /** Values the editor never reads (FUSHI's secrets, the pack's hidden settings): hidden in what it hears. */
  hidden: readonly string[];
  /**
   * Validated blocked-call observations passed to the editor (owner decision 2026-12-21): bounded prompt
   * slice shown to the editor.
   */
  observations?: readonly BlockedObservation[];
  /**
   * Full untruncated 7-day blocked-call observations from ToolHealth for the pack: used by the card and
   * guard so an observation outside the editor's prompt slice still triggers source notes and checks (F3).
   * Falls back to `observations` when absent.
   */
  allObservations?: readonly BlockedObservation[];
  /** Home folder for tilde-shortening and resolving observed writable paths (defaults to user home). */
  home?: string;
}

/** How much of the owner's words, and of the suggestion, the pack editor's card shows, at most (characters). */
export const EDITOR_WORDS_SHOWN = { owner: 400, suggestion: 600 } as const;

/** The card's lines of what the pack editor worked from: the owner's words, then the suggestion. */
function editorInputLines(e: EditorMark): string[] {
  const block = (title: string, text: string, max: number) => [
    title,
    "```",
    ...fenced(
      cutAt(text, max)
        .split("\n")
        .flatMap((l) => wrap(visible(l))),
    ),
    "```",
  ];
  return [
    ...(e.owner && e.owner.length > 0
      ? block("**Your words it worked from:**", e.owner.join("\n"), EDITOR_WORDS_SHOWN.owner)
      : []),
    ...(e.suggestion !== undefined
      ? block(
          e.untrusted
            ? "**The suggestion it was given, from a session that read outside content:**"
            : "**FUSHI's suggestion it was given:**",
          e.suggestion,
          EDITOR_WORDS_SHOWN.suggestion,
        )
      : []),
  ];
}

/** Where the pack editor reads the tool format: its prompt (./editor.ts). */
export const EDITOR_FORMAT_HELP =
  "The tool format and the operations are in your prompt; the pack's own files, with `read_pack`.";

/** The first lines of a card for a change the pack editor wrote (owner decision 2026-12-19). */
export const EDITOR_UNTRUSTED_LINE =
  "⚠ Based on FUSHI's suggestion from a session that read outside content. FUSHI's pack editor, a fresh session, wrote this change from your own words in that conversation and took the suggestion as data only, but the suggestion may have been steered: check every line.";

/**
 * Leading card warning when a change adds a host, writable folder or value matching a blocked-call
 * observation whose origin was not a clean owner conversation (F2).
 */
export function editorObservedWarningLine(origins: readonly string[]): string {
  const who = [...new Set(origins)].join(", ");
  return `⚠ Includes a host, folder or value seen in a blocked call (${who}): a conversation that read outside content can aim a call at anything. Check every line before you tap.`;
}
export function editorLine(e: Pick<EditorMark, "suggested" | "untrusted" | "observations">): string {
  const parts = [
    "your own words in the conversation",
    ...(e.suggested ? [e.untrusted ? "that suggestion" : "FUSHI's suggestion"] : []),
    ...((e.observations?.length ?? 0) > 0 ? ["FUSHI's own blocked-call observations"] : []),
    "the pack's files",
    "the tool format",
  ];
  const last = parts.pop();
  return `Written by FUSHI's pack editor, a fresh session that read only ${parts.join(", ")} and ${last}.`;
}

/**
 * What a session hears of a refusal's detail once fushid told the owner (owner decision 2026-12-04): never
 * the detail itself, and not to read it back, since reading the notice marks the session and an install
 * asked after it is then refused.
 */
export const DETAIL_TO_OWNER =
  "FUSHI has sent the owner the details itself, in a notice in their DM (never to this conversation): ask them to fix it, then ask again. Don't read or quote that notice, or look into the source, yourself (`chat_history`, a quote, Bash, git, file reads): what you read there counts as outside content, and then this conversation can't install packs or change config";

/** How long a refusal waits for the owner's notice to go out before the session hears `DETAIL_SENDING`. */
export const TELL_WAIT_MS = 10_000;

/** The same when the notice was still on its way after `TELL_WAIT_MS` (it may yet arrive). */
export const DETAIL_SENDING =
  "FUSHI is sending the owner the details itself, in a notice in their DM, but it may not have reached them yet; fushid's log has them too, for the owner to read at the terminal. Ask them to look there and fix it, then ask again. Don't read or quote that notice, the log, or the source yourself: what you read there counts as outside content, and then this conversation can't install packs or change config";

/**
 * What a session hears when its change, not the source, makes the load fail (owner decision 2026-12-14): the
 * source loads without it, so it is a value the draft check couldn't judge alone (./draft.ts: a key inside one
 * argument, whose type only the source knows) or how the values fit the rest of the pack. Nothing goes to the
 * owner.
 */
export const FROM_THE_CHANGE =
  "The source loads without your change, so this comes from your operations: a value the tool format doesn't take where it went (such as an argument's maxLen over its type's limit), or how they fit the rest of the pack (an argument the command doesn't use, a placeholder no argument declares, a tool name another pack has). Nothing was asked, written or sent to the owner: fix it and send the change again (`schema` has the tool format)";

/** The same when the owner wasn't told (the send failed, the hour's notices are used up, the DM isn't known). */
export const DETAIL_NOT_SENT =
  "FUSHI couldn't send the owner the details yet; they are in fushid's log, for the owner to read at the terminal. Ask them to look there and fix it, then ask again. Don't read the log or look into the source yourself: what you read there counts as outside content, and then this conversation can't install packs or change config";

/** The source read and loaded, against what is installed. */
interface Planned {
  name: string;
  source: PackSource;
  /** Where the files were read: the folder, or the snapshot's folder. */
  from: string;
  commit?: string;
  files: Map<string, Buffer>;
  modes: Map<string, number>;
  candidate: string;
  /** The installed folder's files (none: not installed). */
  installedFiles: Map<string, Buffer>;
  installed: string;
  next: LoadedPack;
  nextLoad: PackLoad;
  prev?: LoadedPack;
  prevLoad?: PackLoad;
  /** Why the installed version didn't load, when it didn't. */
  prevRefused?: string;
  /** A `change`: the operations, the source's hash before them, and the files they edit. */
  change?: PlannedChange;
  /**
   * The git checkout a folder source is in (a `.git` at or above it), if any: the update is committed there
   * once its trial holds (owner decision 2026-12-12).
   */
  repo?: string;
}

/** A `change` as planned: the edit the card shows and the tap writes into the source folder. */
interface PlannedChange {
  ops: PackOp[];
  /** The source's files hash before the edit. */
  source: string;
  edits: SourceFileEdit[];
  version: { from: string; to: string };
  /** Each tool a key path's operation names, as the source said it before and after the edit. */
  fieldTools: ToolEntries[];
}

export class PackRequests {
  readonly #o: PackRequestsOptions;
  readonly #now: () => Date;

  constructor(o: PackRequestsOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /**
   * `show` (see the header): the installed packs, the registered sources and what each holds now, and the
   * exact change that registers a missing source. Reads only.
   */
  show(viewer?: SessionViewer): { ok: boolean; text: string } {
    const c = this.#o.config();
    const live = this.#o.live();
    const home = this.#o.homeDir;
    const out: string[] = [];

    // The installed packs: the packs folder's own, then a listed pack with no folder, then the bundled ones.
    // Every line is fushid's own wording, the pack's name and version, and the folders FUSHI chose: nothing
    // from a pack's files, the loader's reasons or an install record but its checked fields.
    const entries = packEntries(home);
    const folders = entries.filter((e) => e.kind === "folder").map((e) => e.name);
    const hashes = new Map<string, string | Error>();
    /** An installed folder's files hash (an Error when it can't be read); undefined: not installed. */
    const installedHash = (name: string): string | Error | undefined => {
      if (!folders.includes(name)) return undefined;
      if (!hashes.has(name))
        try {
          hashes.set(name, packDirHash(join(home, name)));
        } catch (err) {
          hashes.set(name, err as Error);
        }
      return hashes.get(name);
    };
    const lines: string[] = [];
    for (const e of entries.slice(0, SHOW_MAX_PACKS)) {
      const dir = join(home, e.name);
      if (BUNDLED_PACKS.has(e.name)) {
        lines.push(
          `- ${code(tildeOf(dir))}: ignored, ${e.name} is bundled with FUSHI (the bundled one loads).`,
        );
        continue;
      }
      if (e.kind !== "folder") {
        lines.push(
          `- ${code(e.name)}: ${code(tildeOf(dir))} is ${e.kind === "link" ? "a link" : "not a folder"}, so the loader refuses it (a pack is a real folder in the packs folder)${c.packs.includes(e.name) ? "" : "; config.yaml's `packs` doesn't list it"}.`,
        );
        continue;
      }
      const hash = installedHash(e.name) as string | Error;
      const loaded = live.packs.find((x) => x.name === e.name && !x.bundled);
      const top = loaded ? undefined : packYamlTop(dir);
      const version =
        loaded && isPackVersion(loaded.version)
          ? loaded.version
          : typeof top === "object" && isPackVersion(top.version)
            ? top.version
            : "(version unknown)";
      const status = loaded
        ? "loaded"
        : live.refused.some((x) => x.name === e.name)
          ? "not loaded: the loader refuses it (FUSHI's pack notice in the owner's DM, and `fushi status`, say why)"
          : c.packs.includes(e.name)
            ? "not loaded"
            : "not loaded: config.yaml's `packs` doesn't list it";
      const rec = this.#record(e.name, hash);
      const origin =
        rec.state === "ok"
          ? `installed by FUSHI from ${recordWhere(rec.rec)} on ${rec.rec.at.slice(0, 10)}`
          : rec.state === "changed"
            ? "its files don't match FUSHI's install record (changed since, or copied in with it), so where it came from isn't known"
            : rec.state === "source-gone"
              ? "installed by FUSHI from a skills source config.yaml no longer lists"
              : "where it came from isn't recorded (put there by hand, or installed before FUSHI kept that record)";
      const unreadable = hash instanceof Error ? `; its files can't be read: ${readProblem(hash)}` : "";
      lines.push(`- ${code(e.name)} ${version} in ${code(tildeOf(dir))}: ${status}; ${origin}${unreadable}.`);
    }
    if (entries.length > SHOW_MAX_PACKS)
      lines.push(`- … and ${entries.length - SHOW_MAX_PACKS} more, not listed.`);
    const present = new Set(entries.map((e) => e.name));
    for (const name of c.packs)
      if (!BUNDLED_PACKS.has(name) && !present.has(name))
        lines.push(
          `- ${code(name)}: listed in config.yaml's \`packs\`, but not installed (no folder ${code(tildeOf(join(home, name)))}).`,
        );
    out.push(
      ...(lines.length > 0
        ? [`Installed packs (in ${code(tildeOf(home))}):`, ...lines]
        : [`No packs are installed in ${code(tildeOf(home))}.`]),
    );
    const bundled = live.packs.filter((x) => x.bundled);
    if (bundled.length > 0)
      out.push(
        `Bundled with FUSHI (an upgrade brings their new versions; they take no source): ${bundled.map((x) => `${x.name} ${x.version}`).join(", ")}.`,
      );

    // The registered sources, each checked now.
    const sources = Object.keys(c.packSources).sort();
    out.push("");
    if (sources.length === 0)
      out.push("No pack sources are registered: config.yaml's `packSources` names none.");
    else {
      out.push("Pack sources (config.yaml's `packSources`):");
      for (const name of sources)
        out.push(
          this.#sourceLine(
            name,
            c.packSources[name] as PackSource,
            entries.some((e) => e.name === name && e.kind !== "folder") ? "not-folder" : installedHash(name),
            c.packs,
          ),
        );
    }

    // The exact change that registers a missing source: for each installed or listed pack with none.
    const missing = [...new Set([...folders, ...c.packs])]
      .filter((n) => !BUNDLED_PACKS.has(n) && !(n in c.packSources))
      .sort();
    if (missing.length > 0) {
      out.push(
        "",
        "Packs with no registered source: propose the change shown with `config_request` to register one (fushid checks the folder itself; the owner's card shows what it holds):",
      );
      for (const name of missing.slice(0, SHOW_MAX_PACKS))
        out.push(this.#registerLine(name, installedHash(name)));
    } else if (sources.length === 0)
      out.push(
        "",
        `To install a new pack, register its source first: ask the owner which folder holds the pack (its pack.yaml at the top), then propose ${code(registerChange("<pack name>", { dir: "<the folder holding its pack.yaml>" }))} with \`config_request\`.`,
      );
    out.push(
      "",
      "fushid checks a source itself when a `config_request` proposes it: the folder must be one only the owner writes, be there, and hold a pack.yaml at its top naming the pack. A refusal says what's wrong (and names a subfolder that holds the pack, if one does), and the owner's card shows the version it holds. So never look into a pack's folder or its repo yourself (Bash, git, file reads): what that reads can count as outside content, and a conversation that read outside content can't change config.yaml or install a pack.",
    );
    const health = this.#o.health?.lines(viewer) ?? [];
    if (health.length > 0)
      out.push(
        "",
        "The loaded tools' health (FUSHI's own look: a check at load, a failure's diagnosis; `diagnose` with `tool` looks again):",
        ...health,
      );
    // What a `change` can name (owner decision 2026-12-11): each tool of a pack whose source is a folder, with
    // the fields it declares as installed. Field names only, never a value: a pack's text stays out, but for
    // the program's name, the plain words its command starts with and its identity flags (2026-12-14,
    // `runsLine`), what a session needs to read the program's help and write a tool like it.
    const secrets = [...(this.#o.secrets?.() ?? [])];
    const changeable = live.packs
      .filter(
        (x) => !x.bundled && c.packSources[x.name] !== undefined && "dir" in (c.packSources[x.name] ?? {}),
      )
      .flatMap((x) =>
        x.tools.map(
          (t) =>
            `- ${code(t.name)} (pack ${x.name}): ${runsLine(t, secrets)}; fields ${declaredFields(t).join(", ")}${this.#likeOk(t, x) ? "; can be a `like` for `add_tool`" : ""}`,
        ),
      );
    if (changeable.length > 0)
      out.push(
        "",
        "Tools `change` can edit (each in a pack whose source is a folder; its program and the fixed words its command starts with, the identity it acts as, and the fields it declares as installed, no values). To fix or change a pack (a tool's declaration such as `keychain`, its policy.yaml, pack.yaml or a knowledge doc, a tool added or removed), send `change` with the pack: FUSHI's pack editor writes it from the owner's own words, fushid edits the source folder only on the owner's tap of its card, bumps the version and installs it. What you worked out goes in `suggestion`: a tool's definition (`show` with `pack` and `tool`: every field as installed, secret values hidden), a tool marked as a possible `like` for a new one, and a program's own help (`help` with a tool and its subcommand words) help you suggest it, never asking the owner for a command. Never edit a pack's files or tell the owner to edit them by hand:",
        ...changeable.slice(0, SHOW_MAX_TOOLS),
        ...(changeable.length > SHOW_MAX_TOOLS
          ? [`- … and ${changeable.length - SHOW_MAX_TOOLS} more, not listed.`]
          : []),
      );
    // The program settings the owner classified `editable` (owner decision 2026-12-19): names only here; the
    // value is in the definition of a tool that runs the program.
    const settings = live.packs
      .filter(
        (x) => !x.bundled && c.packSources[x.name] !== undefined && "dir" in (c.packSources[x.name] ?? {}),
      )
      .flatMap((x) =>
        Object.entries(x.programs).flatMap(([program, spec]) => {
          const t = x.tools.find((y) => programBase(y.command[0] ?? "") === programBase(program));
          return (spec.editable ?? []).map(
            (n) =>
              `- ${code(`programs.${visibleName(program)}.env.${n}`)} (pack ${x.name})${t ? `: its value is in ${code(t.name)}'s definition` : ""}`,
          );
        }),
      );
    if (settings.length > 0)
      out.push(
        "",
        "Program settings in pack.yaml the owner made editable from a chat (a `change` sets one whole, as a string; every other setting, and which ones are editable, stay the owner's):",
        ...settings,
      );
    return { ok: true, text: out.join("\n") };
  }

  /**
   * `show` with `pack` and `tool` (owner decision 2026-12-14; ./definition.ts): the tool's full definition as
   * loaded, in YAML, every value FUSHI hides written `<hidden>`, so a session proposes an exact `change`
   * instead of asking the owner to paste a command. Only a tool of a bundled pack or of one FUSHI installed
   * from its registered source: its install record verifies for the loaded files, or the source holds those
   * files now. Never a file of the pack's folder: the loaded manifest only. Reads only.
   */
  definition(pack: string, tool: string): { ok: boolean; text: string } {
    const c = this.#o.config();
    const live = this.#o.live();
    const p = live.packs.find((x) => x.name === pack);
    const t = p?.tools.find((x) => x.name === tool);
    if (!p || !t) {
      const owner = live.packs.find((x) => x.tools.some((y) => y.name === tool));
      if (!p)
        return {
          ok: false,
          text: `no loaded pack \`${pack}\`: \`show\` lists the installed packs and whether each loads`,
        };
      return {
        ok: false,
        text: `pack ${pack} has no loaded tool \`${tool}\`${owner ? ` (pack ${owner.name} has it)` : ""}: \`show\` lists the tools`,
      };
    }
    let origin: string;
    let editable: string;
    if (p.bundled) {
      origin = "bundled with FUSHI";
      editable = "`change` doesn't edit it: a bundled pack changes only with a FUSHI upgrade.";
    } else {
      const source = c.packSources[pack];
      if (!source)
        return {
          ok: false,
          text: `pack ${pack} has no registered source: FUSHI shows a tool's definition only for a bundled pack or one it installed from its registered source (\`show\` gives the \`config_request\` change that registers one)`,
        };
      if (this.#record(pack, p.hash).state !== "ok" && !this.#sourceHolds(pack, source, p.hash))
        return {
          ok: false,
          text: `pack ${pack}'s installed files aren't ones FUSHI installed from its registered source (changed since, or put there by hand): \`install\` from its source first (\`show\` says what it holds), then ask again`,
        };
      origin = `installed from its registered source, ${sourceWhere(source)}`;
      editable =
        "dir" in source
          ? "To change it, send `change` with its pack: FUSHI's pack editor writes the change from the owner's own words; put the exact edit you worked out from this definition in `suggestion`. Never ask the owner to paste it."
          : "`change` doesn't edit it: its source is a skills source, pinned by the lock (a change goes upstream).";
    }
    const program = t.command[0] ?? "";
    const envKey = Object.keys(p.programs).find(
      (k) => programBase(k) === programBase(program) && Object.keys(p.programs[k]?.env ?? {}).length > 0,
    );
    // The owner's classification of the program's fixed environment (owner decision 2026-12-19): editable
    // and visible values are shown, the rest hidden.
    const d = toolDefinition(
      t,
      [...(this.#o.secrets?.() ?? [])],
      envClasses(envKey !== undefined ? p.programs[envKey] : undefined),
    );
    if ("refused" in d) return { ok: false, text: d.refused };
    const version = isPackVersion(p.version) ? p.version : "(version unknown)";
    const fence = fenceFor(d.yaml + (d.programEnv ?? ""));
    const out = [
      `Tool \`${t.name}\` of pack ${p.name} ${version}, as FUSHI loaded it (${origin}). Its tools.yaml declares ${declaredFields(t).join(", ")}; every other field shows the default FUSHI loaded it with.`,
      `${fence}yaml`,
      d.yaml.trimEnd(),
      fence,
    ];
    if (d.programEnv !== undefined && d.programEnvNames !== undefined) {
      const at = visibleName(envKey ?? programBase(program));
      const names = d.programEnvNames;
      const list = (xs: readonly string[]) => xs.map((n) => code(visibleName(n))).join(", ");
      const shown = names.editable.length + names.visible.length > 0;
      out.push(
        shown
          ? `FUSHI also sets this for it from pack.yaml's \`programs.${at}.env\`, each value as the owner classified it (\`editable\` and \`visible\` values shown, \`secret\` and unclassified ones hidden):`
          : `FUSHI also sets this for it from pack.yaml's \`programs.${at}.env\` (names only):`,
        `${fence}yaml`,
        d.programEnv.trimEnd(),
        fence,
      );
      const folder = !p.bundled && "dir" in (c.packSources[pack] ?? {});
      if (names.editable.length > 0)
        out.push(
          folder
            ? `Editable from a chat: ${list(names.editable)}. A \`change\` sets one whole, as a string: ${code(JSON.stringify({ op: "set", file: "pack.yaml", path: ["programs", envKey ?? programBase(program), "env", names.editable[0]], value: "<the whole new value>" }))}; copy the value from here and change only what the owner asked. The owner's card shows the changed part.`
            : `Marked editable: ${list(names.editable)} (this pack's source isn't a folder, so \`change\` doesn't edit it).`,
        );
      if (names.visible.length > 0) out.push(`Shown, never changed from a chat: ${list(names.visible)}.`);
      if (shown && names.hidden.length > 0)
        out.push(`Hidden (\`secret\`, or not classified): ${list(names.hidden)}.`);
      if (shown)
        out.push(
          "Every other value, a new name, and the classification itself (pack.yaml's `editable`, `visible` and `secret` lists) are the owner's to change, at the terminal: a `change` to them is refused.",
        );
      for (const w of d.warnings) out.push(`⚠ ${w}.`);
    }
    if (t.env.length > 0)
      out.push(
        "`env` names variables FUSHI passes from its own environment at run time; their values are never shown.",
      );
    if (d.hidden > 0 || (d.programEnvNames?.hidden.length ?? 0) > 0)
      out.push(
        `Where it reads \`${HIDDEN}\`, FUSHI hid a value (a \`secret\` or unclassified environment value, or text that holds one of FUSHI's secrets or looks like a credential): a \`change\` that writes \`${HIDDEN}\` is refused, so leave that place to the owner.`,
      );
    if (d.writtenOut)
      out.push(
        "A `\\u{…}` here is an invisible character written out: a `change` that copies it is refused, so leave that item to the owner.",
      );
    out.push(editable);
    return { ok: true, text: out.join("\n") };
  }

  /** Whether registered source `source` holds exactly the files `hash` names now (pack `name`'s). */
  #sourceHolds(name: string, source: PackSource, hash: string): boolean {
    const r = this.check(name, source);
    if (r.state !== "holds") return false;
    try {
      return filesHash(readPackDir(r.from, { files: MAX_PACK_FILES, bytes: MAX_PACK_BYTES })) === hash;
    } catch {
      return false;
    }
  }

  /** Whether loaded tool `t` of pack `pack` can be a session-written tool's `like` (./authored.ts). */
  #likeOk(t: ToolSpec, pack: LoadedPack): boolean {
    return (
      likeProblem(t, {
        scripts: pack.scripts,
        programPath: this.#o.programPath?.(t.command[0] ?? ""),
        limits: this.#o.sourceLimits(),
      }) === undefined
    );
  }

  /**
   * The rules for a session-written tool (./authored.ts) on the version as loaded: an `add_tool`'s tool
   * against its `like`; an existing tool a key path's operation changes, by what the change introduces or
   * alters (its entry before and after, as the source says it).
   */
  #authored(change: PlannedChange, next: LoadedPack, load: PackLoad): string | undefined {
    const others = load.packs.flatMap((x) => x.tools.map((t) => t.name));
    for (const e of change.fieldTools) {
      const why = changedToolProblem(e, others);
      if (why) return why;
    }
    for (const o of change.ops) {
      if (o.op === "add_tool") {
        const t = next.tools.find((x) => x.name === o.tool);
        const like = next.tools.find((x) => x.name === o.like);
        if (!t || !like) return "the new tool didn't load";
        const why = addedToolProblem({
          tool: t,
          like,
          scripts: next.scripts,
          others,
          programPath: this.#o.programPath?.(like.command[0] ?? ""),
          limits: this.#o.sourceLimits(),
        });
        if (why) return why;
      }
    }
    return undefined;
  }

  /**
   * `diagnose` (owner decision 2026-12-10): fushid re-runs the tool under watch (its check, or its last failed
   * call when it may run again on its own) and answers in its own words; ./health.ts `ToolHealth.diagnose`.
   */
  async diagnose(
    tool: string,
    signal: AbortSignal,
    sessionId?: string,
    viewer?: SessionViewer,
  ): Promise<{ ok: boolean; text: string }> {
    if (!this.#o.health) return { ok: false, text: "tool health isn't kept here" };
    return this.#o.health.diagnose(tool, signal, sessionId, viewer);
  }

  /**
   * `schema` (owner decision 2026-12-14): the tool format in FUSHI's words, generated from the schema it loads
   * tools with (./tool-format.ts): each field `add_tool`'s value takes, each argument type and its keys, the
   * argv forms, the rules for a session-written tool and one generic worked example. No pack's text.
   */
  schema(): { ok: true; text: string } {
    return { ok: true, text: toolFormatText() };
  }

  /**
   * `help` (owner decision 2026-12-14): a loaded tool's program run with plain subcommand words and `--help`,
   * so a session proposing a tool `like` it reads the program's own options instead of asking the owner. Only
   * for a tool that can be a `like` (its program one a session-written tool may run, which FUSHI tracks), as
   * fushid runs its own probes: no network, no Keychain, no credential file, writes only in a temp folder of
   * its own, the basic environment and its pack's fixed variables only. Its output, capped, is shown fenced,
   * every invisible character written out. It isn't always the vendor's fixed text (a program may run the
   * owner's extensions, aliases or plugins, or print local config), so `read` says what ran: the session
   * marks as that tool's own result would (its data class, the owner's taint setting).
   */
  async help(
    tool: string,
    words: readonly string[],
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string; read?: RanTool }> {
    const run = this.#o.runHelp;
    if (!run) return { ok: false, text: "FUSHI can't run a program's help here" };
    const live = this.#o.live();
    const pack = live.packs.find((x) => x.tools.some((t) => t.name === tool));
    const t = pack?.tools.find((x) => x.name === tool);
    if (!pack || !t)
      return { ok: false, text: `no loaded tool \`${tool}\`: \`show\` lists the loaded tools` };
    if (pack.bundled || !this.#likeOk(t, pack))
      return {
        ok: false,
        text: `\`help\` runs only the program of a tool \`show\` marks as a possible \`like\`, and \`${tool}\` isn't one`,
      };
    if (words.length > HELP_WORDS_MAX || words.some((w) => !HELP_WORD.test(w) || w.includes("..")))
      return { ok: false, text: `\`words\` are plain subcommand words, at most ${HELP_WORDS_MAX}` };
    const program = t.command[0] as string;
    const shown = [programBase(program), ...words, "--help"].join(" ");
    let r: HelpRun;
    try {
      // The basic environment and the pack's fixed variables only: never the tool's `env` names, which may
      // name a credential the program would print as a default.
      r = await run([program, ...words, "--help"], {
        ...(t.programEnv ? { set: t.programEnv } : {}),
        signal,
      });
    } catch {
      return { ok: false, text: `\`${shown}\` couldn't be run` };
    }
    if ("refused" in r) return { ok: false, text: `\`${shown}\` couldn't be run in FUSHI's sandbox` };
    if (r.error !== undefined) return { ok: false, text: `\`${shown}\` didn't start` };
    // What the session reads is judged as that tool's own result (owner review 2026-12-14).
    const read = ranTool(t, pack.name);
    const out = r.stdout.trim() !== "" ? r.stdout : r.stderr;
    const how = r.timedOut
      ? `it timed out after ${HELP_TIMEOUT_MS / 1000} s`
      : r.exitCode === 0
        ? "exit 0"
        : `exit ${r.exitCode ?? "by a signal"}: a program may exit non-zero after its help`;
    const head = `\`${shown}\`, run by FUSHI with no network, no credentials, no Keychain and no writes (${how}):`;
    if (out.trim() === "") return { ok: !r.timedOut, text: `${head} it printed nothing.`, read };
    const body = visible(out)
      .replace(/\r(?!\n)/g, "\\u{D}")
      .replace(/```/g, "'''")
      .replace(/\n+$/, "");
    return {
      ok: true,
      read,
      text: [
        head,
        "```",
        body,
        "```",
        ...(r.truncated
          ? [
              `(cut at ${HELP_CAPTURE.bytes} bytes or ${HELP_CAPTURE.lines} lines: add subcommand words for a narrower help)`,
            ]
          : []),
      ].join("\n"),
    };
  }

  /**
   * An installed folder's install record, used only when it describes these files (its hash is theirs) and
   * names a source config.yaml still has: a record copied in by hand with other files says nothing.
   */
  #record(
    name: string,
    hash: string | Error | undefined,
  ):
    | { state: "ok"; rec: InstalledFrom }
    | { state: "none" }
    | { state: "changed" }
    | { state: "source-gone" } {
    const key = this.#o.recordKey();
    const rec = key ? readInstalledFrom(join(this.#o.homeDir, name), key) : undefined;
    if (!rec || rec.pack !== name) return { state: "none" };
    if (typeof hash !== "string" || rec.hash !== hash) return { state: "changed" };
    if ("source" in rec.from && !(rec.from.source in this.#o.config().skills.sources))
      return { state: "source-gone" };
    return { state: "ok", rec };
  }

  /** What a source holds now for pack `name` (./source-dir.ts), with the live limits and the pinned snapshots. */
  check(name: string, source: PackSource): SourceCheck {
    return checkPackSource(name, source, { limits: this.#o.sourceLimits(), snapshot: this.#o.snapshot });
  }

  /** One registered source: what it holds now against the installed files, and what to do about it. */
  #sourceLine(
    name: string,
    source: PackSource,
    installed: string | Error | "not-folder" | undefined,
    listed: readonly string[],
  ): string {
    const head = `- ${code(name)} from ${sourceWhere(source)}`;
    if (BUNDLED_PACKS.has(name))
      return `${head}: never used, ${name} is bundled with FUSHI (an upgrade brings it).`;
    const r = this.check(name, source);
    if (r.state === "unchecked") return `${head}: ${r.reason}.`;
    if (r.state === "problem") {
      const key = "dir" in source ? "dir" : "path";
      const to = r.suggest ?? `<the folder holding ${name}'s pack.yaml>`;
      return `${head}: not usable now: ${r.reason}. To point it at ${r.suggest ? "that folder" : "the right folder (ask the owner which)"}, propose ${code(JSON.stringify({ action: "change", file: "config", ops: [{ op: "set", path: ["packSources", name, key], value: to }] }))} with \`config_request\`.`;
    }
    const at = r.commit ? ` at ${r.commit.slice(0, 12)}` : "";
    let state: string;
    try {
      const h = filesHash(readPackDir(r.from, { files: MAX_PACK_FILES, bytes: MAX_PACK_BYTES }));
      const load = listed.includes(name)
        ? ""
        : `; it loads once config.yaml's \`packs\` lists ${code(name)} (a \`config_request\`)`;
      state =
        installed === undefined
          ? `not installed: \`install\` (pack ${code(name)}) asks the owner to install it${load}`
          : installed === "not-folder"
            ? "the installed entry isn't a real folder (the loader refuses it): the owner fixes that at the terminal first"
            : installed instanceof Error
              ? "the installed folder can't be read, so it can't be compared"
              : h === installed
                ? "the same files as installed: nothing to install"
                : `different files from the installed ones: \`install\` (pack ${code(name)}) asks the owner to update it${load}`;
    } catch (err) {
      state = `but it doesn't read as a pack: ${readProblem(err)}`;
    }
    return `${head}${at}: holds ${name} ${r.version}; ${state}.`;
  }

  /**
   * The exact change that registers a source for installed pack `name`: from its install record when that
   * describes these files, checked now; else with a placeholder folder.
   */
  #registerLine(name: string, hash: string | Error | undefined): string {
    const r0 = this.#record(name, hash);
    const placeholder = { dir: `<the folder holding ${name}'s pack.yaml>` };
    const unknown = `propose ${code(registerChange(name, placeholder))} with the folder the owner names, or one you have reason to think holds it (fushid checks it and says what's wrong)`;
    if (r0.state !== "ok")
      return `- ${code(name)}: ${r0.state === "none" ? "where it came from isn't recorded" : "where it came from isn't known"}: ${unknown}.`;
    const rec = r0.rec;
    const was: PackSource =
      "dir" in rec.from ? { dir: rec.from.dir } : { source: rec.from.source, path: rec.from.path };
    const r = this.check(name, was);
    const from = `FUSHI installed it from ${recordWhere(rec)}`;
    if (r.state === "holds")
      return `- ${code(name)}: ${code(registerChange(name, was))} (${from}; it holds ${name} ${r.version} now).`;
    if (r.state === "unchecked")
      return `- ${code(name)}: ${code(registerChange(name, was))} (${from}; ${r.reason}).`;
    if (r.suggest)
      return `- ${code(name)}: ${code(registerChange(name, "dir" in was ? { dir: r.suggest } : { source: (was as { source: string }).source, path: r.suggest }))} (${from}, but ${r.reason}).`;
    return `- ${code(name)}: ${from}, but ${r.reason}: ask the owner which folder holds it now, then ${unknown.replace(" with the folder the owner names, or one you have reason to think holds it", " with that folder")}.`;
  }

  /**
   * The guard's look before any card: why this install isn't asked, or its pinned input and card. A
   * refusal's detail is told to the owner first, so the session hears whether they have it.
   */
  async plan(i: PackRequestInput, o: ForOwner = {}): Promise<{ ok: true; plan: PackPlan } | Refusal> {
    return this.#plan(i, o);
  }

  /**
   * The pack editor's view of a pack's folder source (owner decision 2026-12-19, clean writers step 2,
   * ./editor.ts), before its writer starts: refused as a change is (a bundled pack, no registered folder
   * source, one that doesn't hold the pack now, a change on trial), a refusal's detail to the owner as for a
   * session's change. Each file of the source, its text hidden as a tool's definition hides text
   * (`hideText`: FUSHI's secrets, anything that looks like a credential), and pack.yaml's environment values no
   * session reads (`secret` or unclassified, in the source or the installed version) written `<hidden>`
   * whole; a file that isn't UTF-8 text by its size only. `hidden`: those values, for what the editor hears
   * later (`tryChange`).
   */
  async editorSource(pack: string): Promise<
    | {
        ok: true;
        files: EditorFile[];
        hidden: string[];
        version: string | undefined;
        /** The installed pack's tools that can be an `add_tool`'s `like`. */
        likes: string[];
      }
    | { ok: false; reason: string }
  > {
    const blocked = this.#o.blocked?.();
    if (blocked) return { ok: false, reason: blocked };
    const r = this.#readSource(pack, true);
    if (!r.ok) return { ok: false, reason: (await this.#refuse(pack, r, {}, "change")).reason };
    const installed = this.#o.live().packs.find((x) => x.name === pack);
    const packYaml = r.files.get("pack.yaml");
    // Its settings are hidden by reading it: one that doesn't parse would show them (independent review
    // 2026-12-19), and no change of the pack could load anyway.
    if (!yamlParses(packYaml))
      return {
        ok: false,
        reason: `pack ${pack}'s pack.yaml in its source doesn't parse now, so FUSHI's pack editor can't read it with its settings hidden: the owner fixes it first`,
      };
    const hidden = [
      ...(this.#o.secrets?.() ?? []),
      ...hiddenEnvValues(installed?.programs ?? {}),
      ...sourceHiddenEnv(packYaml),
    ];
    const files = [...r.files]
      .sort(([a], [b]) => editorRank(a) - editorRank(b) || a.localeCompare(b))
      .map(([path, buf]): EditorFile => {
        const text = buf.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(buf) || text.includes("\u0000"))
          return { path: visibleName(path), bytes: buf.length };
        const shown = path === "pack.yaml" ? hidePackYamlEnv(text) : text;
        return { path: visibleName(path), bytes: buf.length, text: hideText(shown, hidden) };
      });
    const v = (() => {
      try {
        return (parse(packYaml?.toString("utf8") ?? "") as { version?: unknown } | null)?.version;
      } catch {
        return undefined;
      }
    })();
    const likes = installed
      ? installed.tools.filter((t) => this.#likeOk(t, installed)).map((t) => t.name)
      : [];
    return { ok: true, files, hidden, version: typeof v === "string" ? v : undefined, likes };
  }

  /**
   * The pack editor's check of its draft (owner decision 2026-12-19): planned exactly as a session's `change`
   * is (the draft's own values, the edit, the loader in the live load, the rules for a tool a session writes,
   * the pack's self-check, the card and its limits), with every problem's detail back to the editor, hidden,
   * and nothing to the owner. Passed: the plan, whose card says the editor wrote it, and the card's text as the
   * editor may read it. `samples`: calls of the version's tools fushid builds, never runs (`buildCall`), so
   * the editor sees the argv a call would run, or why it is refused.
   */
  async tryChange(
    pack: string,
    ops: readonly PackOp[],
    editor: EditorMark,
    samples: ReadonlyArray<{ tool: string; args: Record<string, unknown> }> = [],
  ): Promise<{ ok: true; plan: PackPlan; text: string } | { ok: false; reason: string }> {
    const built: string[] = [];
    const r = await this.#plan({ action: "change", pack, ops: [...ops] }, { editor }, (q) => {
      for (const x of samples) built.push(sampleLine(q.next.tools, x, this.#now(), editor.hidden));
    });
    const tail =
      built.length > 0
        ? `\n\nThe sample calls, built as FUSHI would run them (never run):\n${built.join("\n")}`
        : "";
    if (!r.ok) return { ok: false, reason: `${r.reason}${tail}` };
    const card = hideText(r.plan.shown.detail, editor.hidden);
    const fence = fenceFor(card);
    return {
      ok: true,
      plan: r.plan,
      text: `It passes FUSHI's checks (the operations, the loader, the rules for a tool a session writes, the pack's self-check if it has one, and the card's limits). The owner's card would read:\n${fence}\n${card}\n${fence}${tail}`,
    };
  }

  /** `plan`, with `inspect` shown the planned version (its load) before its scratch copy goes. */
  async #plan(
    i: PackRequestInput,
    o: ForOwner,
    inspect?: (q: Planned) => void,
  ): Promise<{ ok: true; plan: PackPlan } | Refusal> {
    if ((i.action !== "install" && i.action !== "change") || !i.pack)
      return { ok: false, reason: "`show` asks nothing" };
    const blocked = this.#o.blocked?.();
    if (blocked) return { ok: false, reason: blocked };
    // The session's own draft first (owner decision 2026-12-14): every problem in its operations' own values
    // goes back to it, precisely, before the source is read; none of it is the source's, so none goes to the
    // owner (./draft.ts).
    if (i.action === "change") {
      const draft = this.#draft(i.pack, i.ops ?? []);
      if (draft.length > 0)
        return {
          ok: false,
          reason: o.editor ? draftRefusal(draft, EDITOR_FORMAT_HELP) : draftRefusal(draft),
        };
    }
    const p = this.#read(i.pack, i.action === "change" ? (i.ops ?? []) : undefined);
    if (!p.ok) return this.#refuse(i.pack, p, o, i.action);
    let c: { ok: true; plan: PackPlan } | Refusal;
    try {
      const q = p.planned;
      inspect?.(q);
      // The pack's own self-check on this version, before any card (owner decision 2026-12-18).
      const checked = await this.#selfCheck(q, i.action);
      if (!checked.ok) c = checked;
      else {
        // A source in a git checkout: which of the files FUSHI will commit hold uncommitted changes now.
        const preview =
          q.repo && this.#o.git
            ? await commitPreview(this.#o.git, q.from, q.repo, commitPaths(q))
            : undefined;
        c = this.#card(q, preview, checked.passed, o.editor);
      }
    } finally {
      p.cleanup();
    }
    return c.ok ? c : this.#refuse(i.pack, c, o, i.action);
  }

  /**
   * The candidate's self-check (owner decision 2026-12-18), when its pack.yaml declares one: its command run
   * by `selfCheck` in a copy of the version's files made for it alone, read-only (its folder and files lose
   * their write bits; on macOS the sandbox lets it write only its own temp folder), with no network, no
   * credentials and no Keychain. Passed: the card says so (`passed`, the command). Failed (an exit but 0, its
   * time limit, not starting, the sandbox refusing it, or no runner here): refused before any card. The
   * session hears how it failed in fixed words, then (owner decision 2026-12-19, so it fixes its change
   * instead of guessing) the same start of what it printed, hidden as a tool's definition hides (`hideText`):
   * FUSHI's secrets, the pack's own environment values no session reads (`secret` or unclassified, in this
   * version or the installed one), and anything that looks like a credential. The owner's notice quotes the
   * command and that start (`SELF_CHECK_EXCERPT`), FUSHI's secrets and credential-looking values redacted.
   * Each run is a `pack.self_check` audit row (passed or failed, never its output). No `selfCheck`: nothing
   * runs.
   */
  async #selfCheck(
    p: Planned,
    action: "install" | "change",
  ): Promise<{ ok: true; passed?: string } | Refusal> {
    const spec = p.next.selfCheck;
    if (!spec) return { ok: true };
    const command = spec.command.join(" ");
    const started = this.#now().getTime();
    const audit = (decision: "passed" | "failed", reason?: string, r?: SelfCheckRun) => {
      try {
        this.#o.audit?.write({
          actor: "fushid",
          kind: SELF_CHECK_AUDIT_KIND,
          decision,
          ...(reason !== undefined ? { reason } : {}),
          refs: {
            pack: p.name,
            version: p.next.version,
            action,
            ...(r && !("refused" in r) ? { exitCode: r.exitCode, timedOut: r.timedOut } : {}),
            ms: Math.max(0, this.#now().getTime() - started),
          },
        });
      } catch (err) {
        this.#o.log?.(`packs: the self-check's audit row couldn't be written: ${errorText(err)}`);
      }
    };
    const on = action === "change" ? "the pack with this change" : "this version";
    const run = this.#o.selfCheck;
    if (!run) {
      audit("failed", "no self-check runner here");
      return {
        ok: false,
        reason: `the pack declares a self-check (pack.yaml \`selfCheck\`), which FUSHI can't run here, so it can't check ${on}`,
      };
    }
    const program = programBase(spec.command[0] ?? "");
    const set = Object.entries(p.next.programs).find(([k, v]) => programBase(k) === program && v.env)?.[1]
      .env;
    const tmp = this.#o.tmpDir ?? tmpdir();
    let r: SelfCheckRun;
    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(tmp, "fushi-selfcheck-"));
      const folder = join(dir, p.name);
      writeTree(folder, p.files, p.modes);
      writeBits(folder, false);
      r = await run(spec.command, { cwd: folder, timeoutMs: spec.timeoutMs, ...(set ? { set } : {}) });
    } catch (err) {
      r = { refused: `its folder couldn't be made: ${errorText(err)}` };
    } finally {
      if (dir !== undefined) {
        writeBits(dir, true);
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const scrub = (text: string) =>
      dir === undefined ? text : text.split(dir).join(join(tmp, "fushi-selfcheck-<random>"));
    if ("refused" in r) {
      audit("failed", "the sandbox refused it", r);
      return {
        ok: false,
        reason: `the pack's self-check couldn't run in FUSHI's sandbox, so FUSHI can't check ${on}`,
        detail: scrub(`the pack's self-check \`${command}\` couldn't run in FUSHI's sandbox: ${r.refused}`),
        kind: "fushi",
      };
    }
    if (r.error === undefined && !r.timedOut && r.exitCode === 0) {
      audit("passed", undefined, r);
      return { ok: true, passed: command };
    }
    const how =
      r.error !== undefined
        ? "didn't start"
        : r.timedOut
          ? `timed out after ${spec.timeoutMs / 1000} s`
          : r.exitCode === null
            ? "was stopped by a signal"
            : `exited ${r.exitCode}`;
    audit("failed", how, r);
    const hide = redactor(() => this.#o.secrets?.() ?? []);
    const said = [
      ...(r.error !== undefined ? [`(it didn't start: ${r.error})`] : []),
      ...(r.stderr.trim() !== "" && r.stdout.trim() !== "" ? ["stderr:"] : []),
      ...(r.stderr.trim() !== "" ? r.stderr.replace(/\n+$/, "").split("\n") : []),
      ...(r.stderr.trim() !== "" && r.stdout.trim() !== "" ? ["stdout:"] : []),
      ...(r.stdout.trim() !== "" ? r.stdout.replace(/\n+$/, "").split("\n") : []),
    ];
    const excerpt = cutAt(said.slice(0, SELF_CHECK_EXCERPT.lines).join("\n"), SELF_CHECK_EXCERPT.chars);
    const shown =
      said.length > 0
        ? `It printed (its first lines, secrets hidden):\n${hide(excerpt)}`
        : "It printed nothing.";
    // The session's copy: the same lines, hidden from it as a tool's definition is (`hideText`), with the
    // pack's own values no session reads (in either version) counted as secrets.
    const forSession = hideText(scrub(excerpt), [
      ...(this.#o.secrets?.() ?? []),
      ...hiddenEnvValues(p.next.programs),
      ...hiddenEnvValues(p.prev?.programs ?? {}),
    ]);
    const fence = fenceFor(forSession);
    return {
      ok: false,
      reason: `the pack's own self-check (pack.yaml \`selfCheck\`) fails on ${on}: it ${how}`,
      detail: scrub(
        `the pack's self-check \`${hide(command)}\` ${how} on ${on === "this version" ? `version ${p.next.version}` : on}; it runs on every version before its card, in a read-only copy of its folder, with no network and no credentials. ${shown}`,
      ),
      output:
        said.length > 0
          ? [
              `What the self-check printed (its first ${SELF_CHECK_EXCERPT.lines} lines, at most ${SELF_CHECK_EXCERPT.chars} characters; FUSHI's secrets, the pack's hidden settings and anything that looks like a credential written \`${HIDDEN}\`):`,
              fence,
              forSession,
              fence,
              action === "change"
                ? "If your change is what it refuses, fix the change and send it again."
                : "If the pack's files are what it refuses, the owner fixes them in its source.",
            ].join("\n")
          : "The self-check printed nothing.",
    };
  }

  /**
   * The problems in a `change`'s own values (./draft.ts), checked against the loaded tools: a new tool's name
   * and descriptions are held apart from every loaded tool's but those the same request removes, and a name
   * another pack's tool has is named with that pack.
   */
  #draft(pack: string, ops: readonly PackOp[]): string[] {
    try {
      return this.#draftOf(pack, ops);
    } catch {
      // A check that fails on its own leaves the draft to the plan, as before it existed.
      return [];
    }
  }

  #draftOf(pack: string, ops: readonly PackOp[]): string[] {
    const live = this.#o.live();
    const removed = new Set(ops.flatMap((x) => (x.op === "remove_tool" ? [x.tool] : [])));
    const tools = live.packs.flatMap((x) => x.tools.map((t) => ({ name: t.name, pack: x.name })));
    return draftProblems(ops, {
      others: tools.filter((t) => !removed.has(t.name)).map((t) => t.name),
      takenBy: (name) => tools.find((t) => t.name === name && t.pack !== pack)?.pack,
      commandOf: (name) =>
        live.packs.find((x) => x.name === pack)?.tools.find((t) => t.name === name)?.command,
    });
  }

  /**
   * A refusal as the session gets it: a detail (it quotes the source) goes to the owner from fushid, and the
   * session hears only whether the owner has it (`DETAIL_TO_OWNER`, `DETAIL_NOT_SENT`).
   */
  async #refuse(
    pack: string,
    r: Refusal,
    o: ForOwner = {},
    action: "install" | "change" = "install",
  ): Promise<Refusal> {
    // The pack editor's own check (owner decision 2026-12-19): the detail is about the pack's files, which it
    // reads, so it goes back to it, hidden as they are; the owner gets no notice for a draft.
    if (o.editor) {
      const hide = (t: string) => hideText(t, o.editor?.hidden ?? []);
      // A failed self-check: what it printed, as a session reads it (`output`, hidden already); else the detail.
      return {
        ...r,
        reason:
          r.output !== undefined
            ? `${r.reason}\n\n${r.output}`
            : `${r.reason}${r.detail !== undefined ? ` (details: ${hide(r.detail)})` : ""}`,
      };
    }
    if (r.detail === undefined) return r;
    // The owner's own command (`/fushi fix`): its answer goes to the owner alone, so the detail goes with it.
    if (o.owner) return { ...r, reason: `${r.reason} (details: ${r.detail})` };
    const source = this.#o.config().packSources[pack];
    // The guard and the tool wait for the owner's DM, but not long: a send that hangs would hold the
    // session's call, which its stop doesn't reach. Past the wait the notice may still go out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), this.#o.tellWaitMs ?? TELL_WAIT_MS);
      timer.unref?.();
    });
    let told: boolean | "late" = false;
    try {
      const sent = Promise.resolve(
        this.#o.tellOwner?.({
          pack,
          ...(source ? { where: sourceWhere(source) } : {}),
          detail: r.detail,
          action,
          ...(r.kind ? { kind: r.kind } : {}),
          ...(r.asIs ? { asIs: true } : {}),
        }),
      ).then(
        (x) => x === true,
        // A send that fails after the wait is the log's: never an unhandled rejection.
        () => false,
      );
      told = await Promise.race([sent, late]);
    } catch {
      told = false;
    } finally {
      clearTimeout(timer);
    }
    const line = told === "late" ? DETAIL_SENDING : told ? DETAIL_TO_OWNER : DETAIL_NOT_SENT;
    return { ...r, reason: `${r.reason}. ${line}${r.output !== undefined ? `\n\n${r.output}` : ""}` };
  }

  /**
   * Installs exactly what the card pinned (the tap's caller checks the approval): the source still hashes
   * as the card's version, the installed folder as it was. Staged, swapped in by renames, recorded first;
   * then the restart.
   */
  async run(
    i: PackRequestInput,
    who: { approvalId: string; sessionId: string },
    o: ForOwner = {},
  ): Promise<{ ok: boolean; changed: boolean; text: string }> {
    if (i.action === "change") return this.#runChange(i, who, o);
    const no = (why: string) => ({
      ok: false,
      changed: false,
      text: `Not installed: ${why.replace(/\.+$/, "")}. Nothing changed; ask again for a new card.`,
    });
    if (i.action !== "install" || !i.pack || !i.pinned)
      return no("this request isn't the one its card showed");
    const blocked = this.#o.blocked?.();
    if (blocked) return no(blocked);
    const r = this.#read(i.pack);
    if (!r.ok) return no((await this.#refuse(i.pack, r)).reason);
    const p = r.planned;
    r.cleanup();
    if (p.candidate !== i.pinned.candidate)
      return no(`the source of pack ${p.name} changed since the card was made`);
    if (p.installed !== i.pinned.installed)
      return no(`the installed pack ${p.name} changed since the card was made`);
    return this.#swapIn(p, who, no);
  }

  /**
   * A `change` as its card pinned it (owner decision 2026-12-11): the source and the installed folder still
   * hash as they did, and the operations still give the card's files. Then the edit is written into the
   * source folder (each file backed up first) and the result installed as an install's tap does.
   */
  async #runChange(
    i: PackRequestInput,
    who: { approvalId: string; sessionId: string },
    o: ForOwner,
  ): Promise<{ ok: boolean; changed: boolean; text: string }> {
    const no = (why: string) => ({
      ok: false,
      changed: false,
      text: `Not changed: ${why.replace(/\.+$/, "")}. Nothing changed; ask again for a new card.`,
    });
    if (!i.pack || !i.ops || !i.pinned?.source) return no("this request isn't the one its card showed");
    const blocked = this.#o.blocked?.();
    if (blocked) return no(blocked);
    const r = this.#read(i.pack, i.ops);
    if (!r.ok) return no((await this.#refuse(i.pack, r, o, "change")).reason);
    const p = r.planned;
    r.cleanup();
    if (p.change?.source !== i.pinned.source)
      return no(`the source of pack ${p.name} changed since the card was made`);
    if (p.installed !== i.pinned.installed)
      return no(`the installed pack ${p.name} changed since the card was made`);
    if (p.candidate !== i.pinned.candidate) return no("the change no longer gives what the card showed");
    return this.#swapIn(p, who, no, o);
  }

  /**
   * The planned version staged, recorded and swapped in, then the restart. A `change` writes its edit into
   * the source folder between the record and the swap, and undoes it if the swap fails.
   */
  async #swapIn(
    p: Planned,
    who: { approvalId: string; sessionId: string },
    no: (why: string) => { ok: boolean; changed: boolean; text: string },
    o: ForOwner = {},
  ): Promise<{ ok: boolean; changed: boolean; text: string }> {
    const target = join(this.#o.homeDir, p.name);
    // A staging folder an earlier tap left (cut off before its swap) goes first.
    try {
      for (const n of readdirSync(this.#o.homeDir))
        if (n.startsWith(`.staging-${p.name}-`))
          rmSync(join(this.#o.homeDir, n), { recursive: true, force: true });
    } catch {}
    const staging = join(this.#o.homeDir, `.staging-${p.name}-${randomBytes(4).toString("hex")}`);
    const now = this.#now();
    try {
      writeTree(staging, p.files, p.modes);
      if (packDirHash(staging) !== p.candidate)
        throw new Error("the staged copy doesn't hash as the card's version");
      // Where this version came from, for `show`: beside the files, outside every hash, signed.
      const body: Omit<InstalledFrom, "mac"> = {
        pack: p.name,
        version: p.next.version,
        hash: p.candidate,
        from:
          "dir" in p.source
            ? { dir: p.source.dir }
            : { source: p.source.source, path: p.source.path, commit: p.commit as string },
        at: now.toISOString(),
      };
      const key = this.#o.recordKey();
      if (key)
        writeFileSync(
          join(staging, INSTALLED_FROM),
          `${JSON.stringify({ ...body, mac: recordMac(key, body) } satisfies InstalledFrom, null, 2)}\n`,
          { flag: "wx", mode: 0o600 },
        );
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      // FUSHI's own folder failed, not the source; a write's error names the file, and the file's name is
      // the source's. The staging folder's random name stays out of the detail (the notice's repeat key).
      const at = join(this.#o.homeDir, `.staging-${p.name}-<random>`);
      return no(
        (
          await this.#refuse(
            p.name,
            {
              ok: false,
              reason: "the new version couldn't be staged in FUSHI's packs folder",
              detail: `the new version couldn't be staged in FUSHI's packs folder: ${errorText(err).split(staging).join(at)}`,
              kind: "fushi",
            },
            o,
            p.change ? "change" : "install",
          )
        ).reason,
      );
    }
    const keep = join(this.#o.backupsDir, p.name);
    const had = existsSync(target);
    const backup = had ? uniqueIn(keep, fileStamp(now)) : null;
    // A change: each source file it edits backed up first, so the record can name the backups: beside it, or
    // for a source in a git checkout in FUSHI's own backups (2026-12-12: the commit is the repo's record, and
    // no `.bak` goes into it).
    const sourceKeep = p.change && p.repo ? uniqueIn(keep, `source-${fileStamp(now)}`) : undefined;
    let source: { edit: SourceEdit; stamps: string[] } | undefined;
    if (p.change) {
      const b = backupSource(p.from, p.change.edits, now, sourceKeep);
      if (!b.ok) {
        rmSync(staging, { recursive: true, force: true });
        return no(
          (await this.#refuse(p.name, sourceRefusal(b.error, p.from), o, p.change ? "change" : "install"))
            .reason,
        );
      }
      source = b;
    }
    const dropBackups = () => {
      if (sourceKeep) {
        rmSync(sourceKeep, { recursive: true, force: true });
        return;
      }
      for (const f of source?.edit.files ?? [])
        try {
          unlinkSync(f.backup);
        } catch {}
    };
    // What the start whose trial holds commits in the source's checkout (./commit.ts).
    const commit = commitPlanOf(p, target);
    const record: ConfigChangeRecord = {
      id: newChangeId(now),
      target: "pack",
      file: target,
      backup,
      base: p.installed,
      after: p.candidate,
      keep,
      summary:
        `pack ${p.name} ${p.prev?.version ?? "(none)"} → ${p.next.version}${p.change ? `: ${packOpsPaths(p.change.ops)}` : ""}`.slice(
          0,
          300,
        ),
      approvalId: who.approvalId,
      sessionId: who.sessionId,
      appliedAt: now.toISOString(),
      state: "applied",
      ...(source ? { source: source.edit } : {}),
      ...(commit ? { commit } : {}),
    };
    const recordFile = changeRecordFile(this.#o.personaDir);
    try {
      writeChangeRecord(recordFile, record);
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      dropBackups();
      return no(`the change's record couldn't be written: ${(err as Error).message}`);
    }
    // The edit into the source folder, exactly the card's: then the source must hash as what is installed.
    if (p.change && source) {
      const why = writeSource(source.edit, p.change.edits, source.stamps, p.candidate);
      if (why !== undefined) {
        undoSourceEdit({ source: source.edit });
        dropBackups();
        rmSync(staging, { recursive: true, force: true });
        clearChangeRecord(recordFile);
        return no(
          (await this.#refuse(p.name, sourceRefusal(why, p.from), o, p.change ? "change" : "install")).reason,
        );
      }
    }
    // From here to the restart, the live reload is held: the new version runs only on its trial.
    this.#o.watch?.pause();
    try {
      if (backup) {
        mkdirSync(keep, { recursive: true, mode: 0o700 });
        renameSync(target, backup);
      }
      try {
        renameSync(staging, target);
      } catch (err) {
        if (backup) renameSync(backup, target);
        throw err;
      }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      if (source) {
        undoSourceEdit({ source: source.edit });
        dropBackups();
      }
      clearChangeRecord(recordFile);
      this.#o.watch?.resume();
      return no(`the new version couldn't be swapped in: ${(err as Error).message}`);
    }
    pruneBackups(keep, [...(backup ? [backup] : []), ...(sourceKeep ? [sourceKeep] : [])]);
    this.#o.restart(record);
    const trial = `FUSHI restarts in about ${PACK_RESTART_DELAY_S} s to load it, then runs it on trial: once FUSHI is back and connected for a minute it holds; if it doesn't come back healthy within 3 minutes, the old version goes back on its own`;
    const repoAt = p.repo ? code(repoName(p.repo)) : undefined;
    if (p.change) {
      const n = p.change.edits.length;
      return {
        ok: true,
        changed: true,
        text: `Changed pack ${p.name} in its source folder ${code(tildeOf(p.from))} (${n} file${n === 1 ? "" : "s"}, ${repoAt ? "their old copies kept in FUSHI's backups" : "each one's old copy kept beside it"}) and installed ${p.next.version}${p.prev ? ` over ${p.prev.version} (the old folder is kept with the pack's backups)` : ""}.${repoAt ? ` FUSHI commits the pack's files in ${repoAt}, a git checkout, once the trial holds.` : ""} ${trial}, the edit in the source folder is undone${repoAt ? " and nothing is committed" : ""}, and the owner gets a DM.`,
      };
    }
    return {
      ok: true,
      changed: true,
      text: `Installed pack ${p.name} ${p.next.version}${p.prev ? ` over ${p.prev.version} (the old folder is kept with the pack's backups)` : ""}.${repoAt ? ` FUSHI commits its files in ${repoAt}, a git checkout, once the trial holds.` : ""} ${trial}${repoAt ? ", nothing is committed," : ""} and the owner gets a DM.`,
    };
  }

  /**
   * The source read, staged in a scratch folder and loaded there in the live load, against the installed
   * version. With `ops` (a `change`), the files are the source's with the operations made (./change.ts).
   */
  #read(
    name: string,
    ops?: readonly PackOp[],
  ): { ok: true; planned: Planned; cleanup: () => void } | Refusal {
    const read = this.#readSource(name, ops !== undefined);
    if (!read.ok) return read;
    const { source, from, commit, seen } = read;
    let files = read.files;
    // A change: the operations made in memory, the version bumped; the source as read is what it pins.
    let change: PlannedChange | undefined;
    /** The source's files as read, before a change's operations. */
    const original = files;
    if (ops) {
      const e = editPack(files, ops);
      if (!e.ok) return { ok: false, reason: e.reason, ...(e.detail ? { detail: e.detail } : {}) };
      change = {
        ops: [...ops],
        source: filesHash(files),
        edits: e.edits,
        version: e.version,
        fieldTools: e.fieldTools,
      };
      files = e.files;
    }
    return this.#loaded(name, source, from, commit, files, original, seen, change);
  }

  /**
   * The registered source's files, read as the loader reads a pack: a change's (`change`) only from a folder
   * source that holds a pack of that name now. Each file's mode as the read found it (`seen`).
   */
  #readSource(
    name: string,
    change: boolean,
  ):
    | {
        ok: true;
        source: PackSource;
        from: string;
        commit: string | undefined;
        files: Map<string, Buffer>;
        seen: Map<string, number>;
      }
    | Refusal {
    if (BUNDLED_PACKS.has(name))
      return { ok: false, reason: `pack ${name} is bundled with FUSHI: an upgrade brings it` };
    const c = this.#o.config();
    const source = c.packSources[name];
    if (!source)
      return {
        ok: false,
        reason: `pack ${name} has no source: config.yaml's \`packSources.${name}\` registers one (a \`config_request\`, on the owner's tap)`,
      };
    if (change) {
      // A change edits a folder the owner keeps: never a skills source's snapshot, which FUSHI pinned.
      if (!("dir" in source))
        return {
          ok: false,
          reason: `pack ${name} comes from skills source ${source.source} at the commit the lock pins: FUSHI changes only a pack whose source is a folder on this machine (change it upstream, then a skills check and an install bring it)`,
        };
      const held = this.check(name, source);
      if (held.state !== "holds") return { ok: false, reason: held.reason };
    }
    // Where the files are: the owner's folder as registered, or the pinned snapshot's folder (never outside it).
    let from: string;
    let commit: string | undefined;
    if ("dir" in source) {
      // Normalised (a trailing `/` or `/.` names the same folder), then checked as a registration is: its
      // real path one only the owner writes, no link itself, no link on the way that a session could repoint.
      // The real path the check resolved is the one read: never walked again.
      const p = sourcePathProblem(sourceDirPath(source.dir), this.#o.sourceLimits());
      if ("problem" in p) return { ok: false, reason: `the pack's source folder ${source.dir} ${p.problem}` };
      from = p.real;
    } else {
      const snap = this.#o.snapshot(source.source);
      if (!snap)
        return {
          ok: false,
          reason: `skills source ${source.source} has no pinned snapshot: its update card pins one`,
        };
      from = resolve(snap.tree, source.path);
      const rel = relative(snap.tree, from);
      if (rel.startsWith("..") || rel === "")
        return { ok: false, reason: "the pack's path leaves the source's tree" };
      commit = snap.commit;
    }
    let top: ReturnType<typeof lstatSync> | undefined;
    try {
      top = lstatSync(from);
    } catch {
      top = undefined;
    }
    if (!top?.isDirectory() || top.isSymbolicLink())
      return { ok: false, reason: `the pack's source ${from} isn't a folder` };
    if ("source" in source) {
      const snap = this.#o.snapshot(source.source) as SnapshotInfo;
      let real: string;
      let tree: string;
      try {
        real = realpathSync.native(from);
        tree = realpathSync.native(snap.tree);
      } catch {
        // Gone since the look above (a snapshot swapped under it): FUSHI's own paths only.
        return { ok: false, reason: `the pack's source ${from} isn't a folder` };
      }
      if (!real.startsWith(`${tree}/`))
        return { ok: false, reason: "the pack's path leaves the source's tree" };
      from = real;
    }
    let files: Map<string, Buffer>;
    // Each file's mode as the read's own look at it found it: never a second look, which a file renamed or
    // removed since would fail with its name in the error.
    const seen = new Map<string, number>();
    try {
      files = readPackDir(from, { files: MAX_PACK_FILES, bytes: MAX_PACK_BYTES }, seen);
    } catch (err) {
      // fushid's own words: a name in the folder never reaches the session (`readProblem`); the owner's
      // notice has it.
      return {
        ok: false,
        reason: `the source doesn't read as a pack: ${readProblem(err)}`,
        detail: `the source doesn't read as a pack: ${errorText(err)}`,
      };
    }
    return { ok: true, source, from, commit, files, seen };
  }

  /** The source's files (a change's made), checked and loaded against what is installed. */
  #loaded(
    name: string,
    source: PackSource,
    from: string,
    commit: string | undefined,
    files: Map<string, Buffer>,
    original: ReadonlyMap<string, Buffer>,
    seen: ReadonlyMap<string, number>,
    change: PlannedChange | undefined,
  ): { ok: true; planned: Planned; cleanup: () => void } | Refusal {
    // A folder in a git checkout: the update is committed there once its trial holds (2026-12-12).
    const repo = "dir" in source ? gitCheckoutOf(from) : undefined;
    // Text a card shows as it is: no file name, skill file, knowledge doc or policy.yaml holds a character
    // the owner can't see and a model reads (tag characters, bidi controls, zero-width ones, …).
    const unseen = invisibleProblem(files);
    if (unseen) return unseen;
    const modes = new Map<string, number>();
    for (const rel of files.keys()) modes.set(rel, (seen.get(rel) ?? 0o644) & 0o755);
    const candidate = filesHash(files);
    const target = join(this.#o.homeDir, name);
    let installedFiles: Map<string, Buffer>;
    try {
      installedFiles = existsSync(target) ? readPackDir(target) : new Map();
    } catch (err) {
      // FUSHI's packs folder, not the source: the owner fixes it at the terminal.
      return {
        ok: false,
        reason: `the installed pack ${name} can't be read: ${readProblem(err)}`,
        detail: `the installed pack ${name} can't be read: ${errorText(err)}`,
        kind: "fushi",
      };
    }
    const installed = filesHash(installedFiles);
    if (candidate === installed)
      return {
        ok: false,
        reason: change
          ? `nothing to change: pack ${name} is installed with this change already`
          : `nothing to change: pack ${name} is installed at the source's version already`,
      };
    // Loaded by fushid's own loader in the live load, from a scratch copy, the real folders behind every check.
    const tmp = this.#o.tmpDir ?? tmpdir();
    const scratch = mkdtempSync(join(tmp, "fushi-pack-"));
    const cleanup = () => rmSync(scratch, { recursive: true, force: true });
    // The scratch folder's random name stays out of a detail (the owner's notice is told once per detail).
    const scrub = scratchScrub(scratch, join(tmp, "fushi-pack-<random>"));
    try {
      writeTree(join(scratch, name), files, modes);
      const nextLoad = this.#o.load(name, join(scratch, name));
      const next = nextLoad.packs.find((x) => x.name === name);
      if (!next) {
        // The loader's reason quotes the source: the session hears its kind only (`packFaultText`).
        const why = nextLoad.refused.find((x) => x.name === name);
        cleanup();
        // A change: whose problem it is, the source's as it is or the change's (owner decision 2026-12-14).
        if (change) return this.#changeRefused(name, original, seen, why?.fault);
        return {
          ok: false,
          reason: `the source doesn't load as pack ${name}: ${packFaultText(why?.fault)}`,
          detail: scrub(`the loader refuses it: ${why?.reason ?? "it didn't load"}`),
        };
      }
      let prev: LoadedPack | undefined;
      let prevLoad: PackLoad | undefined;
      let prevRefused: string | undefined;
      if (existsSync(target)) {
        prevLoad = this.#o.load(name, target);
        prev = prevLoad.packs.find((x) => x.name === name);
        if (!prev) prevRefused = prevLoad.refused.find((x) => x.name === name)?.reason ?? "it didn't load";
      }
      // Another pack the new version would make refuse (its tool name, role or skill taken).
      const before = new Set((prevLoad ?? this.#o.live()).refused.map((x) => x.name));
      const broken = nextLoad.refused.find((x) => x.name !== name && !before.has(x.name));
      if (broken) {
        cleanup();
        // A change the source doesn't make on its own: the change's (a tool name another pack has).
        const asIs = change ? this.#asIsBreaks(name, original, seen, broken.name) : undefined;
        if (asIs === false)
          return {
            ok: false,
            reason: `your change would make pack ${broken.name} refuse: ${packFaultText(broken.fault)}. ${FROM_THE_CHANGE}`,
          };
        return {
          ...(asIs ? { asIs: true as const } : {}),
          ok: false,
          reason: `installing it would make pack ${broken.name} refuse: ${packFaultText(broken.fault)}`,
          detail: scrub(`installing it would make pack ${broken.name} refuse: ${broken.reason}`),
        };
      }
      // A session-written tool, or a session's change of a tool's command (owner decision 2026-12-11).
      const authored = change ? this.#authored(change, next, nextLoad) : undefined;
      if (authored) {
        cleanup();
        return { ok: false, reason: authored };
      }
      return {
        ok: true,
        cleanup,
        planned: {
          name,
          source,
          from,
          ...(commit ? { commit } : {}),
          files,
          modes,
          candidate,
          installedFiles,
          installed,
          next,
          nextLoad,
          ...(prev ? { prev } : {}),
          ...(prevLoad ? { prevLoad } : {}),
          ...(prevRefused ? { prevRefused } : {}),
          ...(change ? { change } : {}),
          ...(repo ? { repo } : {}),
        },
      };
    } catch (err) {
      cleanup();
      // FUSHI's scratch copy or its loader failed, not the source's check.
      return {
        ok: false,
        reason: "the source couldn't be checked: loading it failed",
        detail: scrub(
          `the source couldn't be checked: loading a scratch copy of it failed: ${errorText(err)}`,
        ),
        kind: "fushi",
      };
    }
  }

  /**
   * The source as read, before a change's operations, loaded in the live load from a scratch copy of its own:
   * what decides whose problem a change's refusal is. `scrub` hides the scratch folder's random name.
   */
  #loadAsIs<T>(
    name: string,
    files: ReadonlyMap<string, Buffer>,
    seen: ReadonlyMap<string, number>,
    then: (load: PackLoad, scrub: (text: string) => string) => T,
  ): T {
    const tmp = this.#o.tmpDir ?? tmpdir();
    const scratch = mkdtempSync(join(tmp, "fushi-pack-"));
    try {
      const modes = new Map<string, number>();
      for (const rel of files.keys()) modes.set(rel, (seen.get(rel) ?? 0o644) & 0o755);
      writeTree(join(scratch, name), new Map(files), modes);
      return then(
        this.#o.load(name, join(scratch, name)),
        scratchScrub(scratch, join(tmp, "fushi-pack-<random>")),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * A change whose result the loader refuses (owner decision 2026-12-14): when the source loads without it,
   * the problem is the change's, the session's own draft with the rest of the pack: the session hears so,
   * with the kind of problem, and the owner gets no notice. When the source doesn't load as it is either,
   * the problem is the source's: the owner's notice quotes the loader's reason for the source as it is
   * (never the edited one, which would show the session's draft as if it were theirs), and says so.
   */
  #changeRefused(
    name: string,
    original: ReadonlyMap<string, Buffer>,
    seen: ReadonlyMap<string, number>,
    fault: PackFault | undefined,
  ): Refusal {
    try {
      return this.#loadAsIs(name, original, seen, (load, scrub): Refusal => {
        if (load.packs.some((x) => x.name === name))
          return {
            ok: false,
            reason: `your change doesn't load as pack ${name}: ${packFaultText(fault)}. ${FROM_THE_CHANGE}`,
          };
        const why = load.refused.find((x) => x.name === name);
        return {
          ok: false,
          reason: `the source doesn't load as pack ${name} even without this change: ${packFaultText(why?.fault)}`,
          detail: scrub(
            `the loader refuses the source as it is now, before the change: ${why?.reason ?? "it didn't load"}`,
          ),
          asIs: true,
        };
      });
    } catch (err) {
      return {
        ok: false,
        reason: "the source couldn't be checked: loading it failed",
        detail: `the source couldn't be checked: loading a scratch copy of it failed: ${errorText(err)}`,
        kind: "fushi",
      };
    }
  }

  /** Whether the source as it is, before a change, makes pack `other` refuse too; undefined: can't tell. */
  #asIsBreaks(
    name: string,
    original: ReadonlyMap<string, Buffer>,
    seen: ReadonlyMap<string, number>,
    other: string,
  ): boolean | undefined {
    try {
      return this.#loadAsIs(name, original, seen, (load) => load.refused.some((x) => x.name === other));
    } catch {
      return undefined;
    }
  }

  #card(
    p: Planned,
    preview?: CommitPreview,
    selfChecked?: string,
    editor?: EditorMark,
  ): { ok: true; plan: PackPlan } | Refusal {
    const c = this.#o.config();
    const taint = c.sessions.taint?.tools ?? {};
    const prevTools = new Map((p.prev?.tools ?? []).map((t) => [t.name, t]));
    const nextTools = new Map(p.next.tools.map((t) => [t.name, t]));
    const added = [...nextTools.keys()].filter((n) => !prevTools.has(n)).sort();
    const removed = [...prevTools.keys()].filter((n) => !nextTools.has(n)).sort();
    // A tool changes when its own definition does: its program's fixed environment (pack.yaml) is one
    // warning per program below, never an entry for each tool that runs it (2026-12-18: one value used by
    // 12 tools made 12 warnings and 12 entries, and a card too long to show).
    const changed = [...nextTools.keys()]
      .filter(
        (n) =>
          prevTools.has(n) && ownHash(prevTools.get(n) as ToolSpec) !== ownHash(nextTools.get(n) as ToolSpec),
      )
      .sort();
    // Warning lines: what widens FUSHI, then what narrows its checks or isn't shown.
    const home = editor?.home ?? homedir();
    const allObs = editor ? (editor.allObservations ?? editor.observations ?? []) : [];
    const observed =
      editor && allObs.length > 0
        ? findObservedAdditions(added, changed, prevTools, nextTools, editor, allObs, home, p.change?.ops)
        : undefined;
    const observedOps =
      editor && allObs.length > 0 && p.change
        ? findObservedOpValues(p.change.ops, allObs, editor.owner ?? [], home)
        : [];
    if (editor && ((observed && observed.size > 0) || observedOps.length > 0)) {
      const problem = observedGuardProblem(observed, observedOps, editor, home);
      if (problem !== undefined) return { ok: false, reason: problem };
    }
    const widens: string[] = [];
    const warns: string[] = [];
    const obsRiskLines: string[] = [];
    const nonCleanOrigins: string[] = [];
    for (const n of added) widens.push(`New tool ${code(n)}: ${newToolLine(nextTools.get(n) as ToolSpec)}.`);
    for (const n of changed)
      toolWarnings(
        n,
        prevTools.get(n) as ToolSpec,
        nextTools.get(n) as ToolSpec,
        widens,
        warns,
        observed,
        editor,
        home,
      );
    if (observed) {
      for (const a of observed.values()) {
        const from = obsOriginPhrase(a.obs);
        if (!isCleanOwnerOrigin(a.obs.origin)) nonCleanOrigins.push(from);
        const meant = a.kind === "host" ? `reach ${code(a.added)}` : `write ${code(a.added)}`;
        const riskLine = `Apply it only if ${code(a.tool)} is meant to ${meant}: at ${formatObservedAt(a.obs.at)} ${from} was blocked on it, and a conversation that read outside content can aim a call at anything.`;
        warns.push(riskLine);
        obsRiskLines.push(riskLine);
      }
    }
    for (const m of observedOps) {
      const from = obsOriginPhrase(m.obs);
      if (!isCleanOwnerOrigin(m.obs.origin)) nonCleanOrigins.push(from);
      const shownObs = m.obs.kind === "write" ? tildeOf(m.obs.value, home) : m.obs.value;
      const line = `Change to ${code(m.where)} uses ${code(shownObs)} (FUSHI also saw ${from} try it at ${formatObservedAt(m.obs.at)}): a conversation that read outside content can aim a call at anything.`;
      warns.push(line);
      obsRiskLines.push(line);
    }
    // F5: when a tool adds hosts or writable folders while other blocked observations for that tool exist,
    // tell the owner how many were not added.
    if (editor && allObs.length > 0) {
      for (const n of changed) {
        const a = prevTools.get(n) as ToolSpec;
        const b = nextTools.get(n) as ToolSpec;
        if (b.hosts.some((x) => !a.hosts.includes(x))) {
          const rest = allObs.filter(
            (o) => o.kind === "host" && o.tool === n && !b.hosts.some((h) => hostMatches(o.value, h)),
          ).length;
          if (rest > 0)
            warns.push(
              `${rest} other blocked ${rest === 1 ? "host" : "hosts"} for ${code(n)} ${rest === 1 ? "was" : "were"} not added.`,
            );
        }
        if ((b.writable ?? []).some((x) => !(a.writable ?? []).includes(x))) {
          const nextAbs = (b.writable ?? []).map((w) => resolveWritable(w, home));
          const rest = allObs.filter(
            (o) => o.kind === "write" && o.tool === n && !nextAbs.some((abs) => insideFs(o.value, abs)),
          ).length;
          if (rest > 0)
            warns.push(
              `${rest} other blocked ${rest === 1 ? "writable folder" : "writable folders"} for ${code(n)} ${rest === 1 ? "was" : "were"} not added.`,
            );
        }
      }
    }
    widens.push(...programEnvWarnings(prevTools, nextTools));
    // A clean pin covers its tool's pack, so any change to the pack lapses it, the unchanged tools' too.
    // A removed tool: what calls it fails, and the owner's taint setting for it applies to nothing.
    for (const n of removed)
      warns.push(
        `Tool ${code(n)} goes: sessions, jobs and follow-ups that call it fail${taint[`${p.name}/${n}`] !== undefined ? ", and your taint setting for it applies to nothing" : ""}${prevTools.get(n)?.role ? `; coding sessions lose the role ${code(prevTools.get(n)?.role as string)}` : ""}.`,
      );
    const lapsing = [...nextTools.keys()]
      .filter((n) => !added.includes(n) && !changed.includes(n))
      .filter((n) => pinNote(p.name, n, nextTools.get(n) as ToolSpec, taint)?.startsWith("clean pin LAPSES"))
      .sort();
    if (lapsing.length > 0)
      warns.push(
        `Your clean taint pin${lapsing.length > 1 ? "s" : ""} on ${lapsing.map(code).join(", ")} lapse${lapsing.length > 1 ? "" : "s"}: a pin covers its tool's whole pack, so any change to the pack lapses it. ${lapsing.length > 1 ? "Their" : "Its"} results mark sessions again until you pin the new hash${lapsing.length > 1 ? "es" : ""} yourself.`,
      );
    const writeCapable = (t: ToolSpec) =>
      t.role === "change_open_draft" || t.role === "change_update" || t.passthrough !== undefined || t.risky;
    if (!(p.prev?.tools ?? []).some(writeCapable)) {
      const first = p.next.tools.filter(writeCapable).map((t) => t.name);
      if (first.length > 0)
        widens.push(`First tools that can change things outside FUSHI: ${first.map(code).join(", ")}.`);
    }
    // Knowledge docs: who may read them, and group-safe text that changes.
    const docsOf = (l: PackLoad | undefined) =>
      new Map((l?.library.all() ?? []).filter((d) => d.pack === p.name).map((d) => [d.path, d.class]));
    const docsA = docsOf(p.prevLoad);
    const docsB = docsOf(p.nextLoad);
    const differs = (path: string) => {
      const a = p.installedFiles.get(path);
      const b = p.files.get(path);
      return a === undefined || b === undefined || !a.equals(b);
    };
    const opened = [...docsB]
      .filter(([path, cls]) => cls === "group-safe" && docsA.get(path) !== "group-safe")
      .map(([path]) => code(`${p.name}/${path}`));
    if (opened.length > 0)
      widens.push(
        opened.length === 1
          ? `Every allowlisted group may read doc ${opened[0]}.`
          : `Every allowlisted group may read ${opened.length} more docs: ${opened.join(", ")}.`,
      );
    const retold = [...docsB]
      .filter(
        ([path, cls]) =>
          cls === "group-safe" && docsA.get(path) === "group-safe" && differs(`knowledge/${path}`),
      )
      .map(([path]) => code(`${p.name}/${path}`));
    if (retold.length > 0)
      warns.push(
        `Group-safe doc${retold.length > 1 ? "s" : ""} ${retold.join(", ")} change${retold.length > 1 ? "" : "s"} text: every allowlisted group reads the new text.`,
      );
    // The pack's self-check (owner decision 2026-12-18): dropping it narrows what each later version is checked by.
    if (p.prev?.selfCheck && !p.next.selfCheck)
      warns.push(
        `The pack's self-check goes: FUSHI no longer runs ${code(p.prev.selfCheck.command.join(" "))} on its later versions before their cards.`,
      );
    // policy.yaml, entry by entry.
    const policy = policyChanges(policyOf(p.installedFiles), policyOf(p.files));
    widens.push(...policy.widens);
    warns.push(...policy.warns);
    // Skills and pack.yaml.
    const metaLines: string[] = [];
    const skillsA = new Set((p.prev?.skills ?? []).map((s) => s.name));
    const skillsB = new Set(p.next.skills.map((s) => s.name));
    for (const s of skillsB) if (!skillsA.has(s)) metaLines.push(`+ skill ${s}`);
    for (const s of skillsA) if (!skillsB.has(s)) metaLines.push(`- skill ${s}`);
    // pack.yaml leaf by leaf: a program's settings, each of its fixed environment's values.
    const meta = (x: LoadedPack | undefined) =>
      x
        ? {
            version: x.version,
            description: x.description,
            ...(Object.keys(x.programs).length > 0 ? { programs: x.programs } : {}),
            ...(x.selfCheck ? { selfCheck: x.selfCheck } : {}),
          }
        : {};
    metaLines.push(...leafDiff("pack.yaml", meta(p.prev), meta(p.next)));
    // Every file added, changed or removed.
    const leftOut = new Set(
      p.nextLoad.refusedDocs
        .filter((d) => d.id.startsWith(`${p.name}/`))
        .map((d) => d.id.slice(p.name.length + 1)),
    );
    const rows = fileRows(p, docsA, docsB, leftOut);
    // Shown whole, or no card: a skill's files (what sessions are told and run) and group-safe docs (what
    // every allowlisted group reads). The rest while the card fits: other docs, then everything else.
    const must = (r: FileRow) =>
      r.op !== "-" &&
      !FIELDS_SHOWN.test(r.path) &&
      (r.path.startsWith("skills/") || docsB.get(r.path.slice("knowledge/".length)) === "group-safe");
    const blob = rows.find((r) => r.opaque && must(r));
    if (blob)
      return {
        ok: false,
        reason: `${shownKind(blob.path)} isn't text, so the card can't show it, and a skill's files and group-safe docs are shown whole: replace it with text, or copy the pack into ~/.fushi/packs/ by hand`,
        detail: `${visibleName(blob.path)} isn't text, so the card can't show it`,
      };
    const rank = (r: FileRow) =>
      /^skills\/[^/]+\/SKILL\.md$/.test(r.path)
        ? 0
        : must(r)
          ? r.path.startsWith("skills/")
            ? 1
            : 2
          : r.path.startsWith("knowledge/")
            ? 3
            : 4;
    const diffable = rows.filter((r) => r.diff !== undefined).sort((a, b) => rank(a) - rank(b));
    const required = new Set(diffable.filter(must).map((r) => r.path));
    const opaque = rows.filter((r) => r.opaque);
    const kindOf = (r: FileRow) => {
      if (r.opaque) return "binary file";
      if (r.path === "knowledge/index.md") return "knowledge index";
      const cls = docsB.get(r.path.slice("knowledge/".length));
      if (cls !== undefined) return `${cls} knowledge doc`;
      return r.path.startsWith("knowledge/") ? "knowledge file" : "other file";
    };

    const where =
      "dir" in p.source
        ? `folder ${code(p.source.dir)}`
        : `${code(p.source.path)} in skills source ${code(p.source.source)} at ${p.commit?.slice(0, 12)}`;
    // A change (owner decision 2026-12-11): the edit to the source's files first, as a diff of each, whole.
    const ch = p.change;
    const changeSummary = ch
      ? `pack ${p.name}: ${packOpsPaths(ch.ops)}; version ${ch.version.from} → ${ch.version.to}`
      : undefined;
    // A source in a git checkout (owner decision 2026-12-12): FUSHI commits the update there once it holds,
    // and says first which of those files already hold the owner's own uncommitted changes.
    const repoAt = p.repo ? code(repoName(p.repo)) : undefined;
    const dirtyNote =
      preview === undefined
        ? undefined
        : "unread" in preview
          ? "⚠ FUSHI couldn't read the checkout's git status now: if a file it commits holds uncommitted changes of yours, its commit will include them."
          : "refused" in preview
            ? `⚠ FUSHI won't be able to commit it: ${preview.refused}. The update would stay uncommitted.`
            : dirtyLine(preview.dirty)?.replace(/^/, "⚠ ");
    const gitLines = dirtyNote ? wrap(dirtyNote) : [];
    const head = ch
      ? [
          ...wrap(`${changeSummary} (FUSHI bumps the version)`),
          ...wrap(
            `**The edit to its source** (${where}${repoAt ? `; FUSHI will commit this in ${repoAt} once the trial holds` : ""}):`,
          ),
          ...ch.edits.flatMap((e) => {
            const d = textDiff(textOf(e.before), textOf(e.after));
            return [`${code(e.path)} (+${d.plus} −${d.minus}):`, "```", ...fenced(d.lines), "```"];
          }),
          ...gitLines,
          ...(ch.source !== p.installed
            ? wrap(
                editor
                  ? "⚠ The source already differed from the installed version before this edit, and those differences aren't the pack editor's: the install below brings them too."
                  : "⚠ The source already differed from the installed version before this edit: the install below brings those changes too.",
              )
            : []),
          "**Then FUSHI installs the result:**",
        ]
      : [];
    // An added tool (owner decision 2026-12-11): what it does as whom first, in fushid's words.
    const adding = ch?.ops.find((o): o is AddToolOp => o.op === "add_tool");
    const addedTool = adding ? nextTools.get(adding.tool) : undefined;
    const authoredBlock = adding && addedTool ? authoredLines(adding, addedTool) : [];
    const filesChanged = rows.length;
    const summary = `pack ${p.name}: ${p.prev ? `${p.prev.version} → ` : "install "}${p.next.version}; ${added.length} new, ${changed.length} changed, ${removed.length} removed tools; ${filesChanged} file${filesChanged === 1 ? "" : "s"} added, changed or removed`;

    const fullTools = [
      ...added.flatMap((n) => {
        const t = nextTools.get(n) as ToolSpec;
        return [
          `**New tool ${code(n)}**`,
          "```",
          ...fenced(toolLines(t, pinNote(p.name, n, t, taint))),
          "```",
        ];
      }),
      ...changed.flatMap((n) => {
        const a = prevTools.get(n) as ToolSpec;
        const b = nextTools.get(n) as ToolSpec;
        const before = toolLines(a, pinNote(p.name, n, a, taint));
        const after = toolLines(b, pinNote(p.name, n, b, taint, a));
        return [`**Changed tool ${code(n)}**`, "```", ...fenced(changedLines(before, after)), "```"];
      }),
      ...removed.map((n) => `**Removed tool ${code(n)}**`),
    ];
    const briefTools = [
      "**Tools** (a summary: their full fields don't fit on one card):",
      ...(added.length > 0 ? item(`- new: ${added.map(code).join(", ")} (each in the warnings above)`) : []),
      ...changed.flatMap((n) =>
        item(
          `- changed ${code(n)}: ${changedToolLine(prevTools.get(n) as ToolSpec, nextTools.get(n) as ToolSpec, pinNote(p.name, n, nextTools.get(n) as ToolSpec, taint, prevTools.get(n)))}`,
        ),
      ),
      ...(removed.length > 0 ? item(`- removed: ${removed.map(code).join(", ")}`) : []),
    ];
    const toolsTouched = added.length + changed.length > 0;
    const build = (brief: boolean, shown: ReadonlySet<string>, unseen = false) => {
      const hidden = [...diffable.filter((r) => !shown.has(r.path)), ...opaque];
      const kinds = new Map<string, number>();
      for (const r of hidden) kinds.set(kindOf(r), (kinds.get(kindOf(r)) ?? 0) + 1);
      const ws = [
        ...widens,
        ...warns,
        ...(brief && toolsTouched
          ? [
              "This card is a summary: the tools' descriptions, arguments and full commands aren't shown (each tool's identity flags, environment and who can use it are). Read the tools.yaml files in the source before you tap.",
            ]
          : []),
        ...(hidden.length > 0
          ? [
              `Content not shown on this card (past its limit; marked "content not shown" under Files, with line counts): ${[
                ...kinds,
              ]
                .map(([k, n]) => `${n} ${k}${n > 1 ? "s" : ""}`)
                .join(", ")}. Read ${hidden.length > 1 ? "them" : "it"} in the source before you tap.`,
            ]
          : []),
        ...(unseen
          ? [
              "Text on this card holds invisible or reordering characters (format, control, private-use), written out as `\\u{…}`: a model reads them as they are.",
            ]
          : []),
      ];
      const hiddenPaths = new Set(hidden.map((r) => r.path));
      const lines = [
        // The pack editor's change (owner decision 2026-12-19): where it came from, first.
        ...(editor
          ? [
              ...(editor.untrusted ? wrap(EDITOR_UNTRUSTED_LINE) : []),
              ...(nonCleanOrigins.length > 0 ? wrap(editorObservedWarningLine(nonCleanOrigins)) : []),
              ...wrap(editorLine(editor)),
              ...editorInputLines(editor),
            ]
          : []),
        ...authoredBlock,
        ...head,
        summary,
        `From ${where}.`,
        ...(selfChecked !== undefined
          ? wrap(`Its self-check passed on this version: ${code(selfChecked)} (pack.yaml \`selfCheck\`).`)
          : []),
        ...(repoAt && !ch
          ? [
              ...wrap(
                `FUSHI will commit this in ${repoAt} once the trial holds: the pack's files only, never pushed.`,
              ),
              ...gitLines,
            ]
          : []),
        ...(ws.length > 0 ? ["**Warnings:**", ...ws.flatMap((w) => item(`- ⚠ ${w}`))] : []),
        ...(brief ? briefTools : fullTools),
        ...(policy.lines.length > 0 ? ["**policy.yaml:**", "```", ...fenced(policy.lines), "```"] : []),
        ...(metaLines.length > 0 ? ["**Skills and pack.yaml:**", "```", ...fenced(metaLines), "```"] : []),
        ...(rows.length > 0
          ? [
              `**Files** (${rows.filter((r) => r.op === "+").length} added, ${rows.filter((r) => r.op === "~").length} changed, ${rows.filter((r) => r.op === "-").length} removed):`,
              "```",
              ...fenced(
                rows.flatMap((r) => wrap(`${r.line}${hiddenPaths.has(r.path) ? "; content not shown" : ""}`)),
              ),
              "```",
            ]
          : []),
        ...(shown.size > 0 ? ["**Text changes:**"] : []),
        ...diffable
          .filter((r) => shown.has(r.path))
          .flatMap((r) => [
            `${code(r.path)} (+${r.diff?.plus} −${r.diff?.minus}):`,
            "```",
            ...fenced(r.diff?.lines ?? []),
            "```",
          ]),
      ];
      // Anything a pack wrote that a card can't show as it is, written out (and said, above).
      if (!unseen && lines.some((l) => invisibleIn(l) !== undefined)) return build(brief, shown, true);
      const shownLines = lines.flatMap((l) => {
        const v = visible(l);
        return v === l ? [l] : wrap(v);
      });
      return {
        text: shownLines.join("\n"),
        lines: shownLines,
        warnings: ws.length,
        widening: widens.length > 0,
      };
    };
    const fits = (b: ReturnType<typeof build>) =>
      b.text.length <= PACK_DETAIL_MAX_CHARS &&
      b.warnings <= PACK_WIDEN_MAX_LINES &&
      b.lines.every((l) => l.length <= PACK_LINE_MAX);
    let brief = false;
    let card = build(false, required);
    // An added tool's card is shown whole or not at all: a summary would hide its arguments and command.
    if (!fits(card) && adding)
      return {
        ok: false,
        reason: `the card for a new tool would be too long to show whole (${card.text.length} characters, ${card.warnings} warnings; at most ${PACK_DETAIL_MAX_CHARS} and ${PACK_WIDEN_MAX_LINES}): shorten its description or arguments`,
      };
    if (!fits(card)) {
      brief = true;
      card = build(true, required);
    }
    if (!fits(card)) {
      // The skill and group-safe changes alone don't fit, or the card doesn't even without them.
      if (required.size > 0 && fits(build(true, new Set()))) {
        const big = diffable.filter((r) => required.has(r.path));
        const skillFiles = big.filter((r) => r.path.startsWith("skills/")).length;
        const counted = [
          ...(skillFiles > 0 ? [`${skillFiles} skill file${skillFiles === 1 ? "" : "s"}`] : []),
          ...(big.length > skillFiles
            ? [
                `${big.length - skillFiles} group-safe knowledge doc${big.length - skillFiles === 1 ? "" : "s"}`,
              ]
            : []),
        ].join(" and ");
        const listed = big
          .slice(0, REFUSAL_FILES_MAX)
          .map((r) => `${visibleName(r.path)} (+${r.diff?.plus} −${r.diff?.minus} lines)`);
        return {
          ok: false,
          reason: `the changes to ${counted} are too big for one card, and a skill's files and group-safe docs are shown whole: split the change, or copy the pack into ~/.fushi/packs/ by hand`,
          detail: `the changes to ${listed.join(", ")}${big.length > listed.length ? `, and ${big.length - listed.length} more` : ""} are too big for one card`,
        };
      }
      return {
        ok: false,
        reason: `the card would be too long to show whole even as a summary (${card.warnings} warnings, ${card.text.length} characters; at most ${PACK_WIDEN_MAX_LINES} and ${PACK_DETAIL_MAX_CHARS}): split the pack into smaller ones, or copy it into ~/.fushi/packs/ by hand`,
      };
    }
    // The other text diffs, each whole, while the card still fits.
    const shown = new Set<string>(required);
    for (const r of diffable) {
      if (shown.has(r.path)) continue;
      shown.add(r.path);
      const next = build(brief, shown);
      if (fits(next)) card = next;
      else shown.delete(r.path);
    }
    const listed = c.packs.includes(p.name);
    const notes = [
      ...(p.prevRefused
        ? [
            `The installed version doesn't load now (${p.prevRefused.slice(0, 200)}): every tool is listed as new.`,
          ]
        : []),
      ...(listed
        ? []
        : [`It loads once config.yaml's \`packs\` lists \`${p.name}\` (a \`config_request\`).`]),
      ...p.nextLoad.refusedDocs
        .filter((d) => d.id.startsWith(`${p.name}/`))
        .slice(0, 5)
        .map((d) => `Doc ${d.id} is left out: ${d.reason.slice(0, 160)}`),
    ];
    const warned = card.widening
      ? " It widens what FUSHI can do"
      : card.warnings > 0
        ? " Read its warnings"
        : "";
    if (ch)
      return {
        ok: true,
        plan: {
          input: {
            action: "change",
            pack: p.name,
            ops: ch.ops.map(packOpInput),
            pinned: { candidate: p.candidate, installed: p.installed, source: ch.source },
          },
          shown: {
            kind: "pack_request",
            title:
              adding && addedTool
                ? `Add tool ${adding.tool} to pack ${p.name}? ${editor ? "FUSHI's pack editor" : "A session"} wrote it; it acts as ${identityFlags(addedTool.command).join(" ") || "its program's default identity"}`
                : `Change pack ${p.name}?${warned}`,
            // Key paths and versions only: the guard's audit keeps it.
            summary: visible(changeSummary as string).slice(0, 300),
            detail: card.text,
            run: adding ? "Add" : "Apply",
          },
          reasons: [
            ...obsRiskLines,
            p.repo
              ? `Each file FUSHI edits is copied to FUSHI's pack backups first, not beside it: the commit is the repo's record${p.prev ? "; the old installed folder is kept with the pack's backups" : ""}; the change is audited by its key paths only.`
              : `Each file FUSHI edits in the source folder is backed up beside it first (a dot-file ending .bak, which the pack leaves out)${p.prev ? "; the old installed folder is kept with the pack's backups" : ""}; the change is audited by its key paths only.`,
            ...(p.repo ? [commitReason(p.repo)] : []),
            `FUSHI restarts about ${PACK_RESTART_DELAY_S} s after your tap to load it, and runs it on trial: if FUSHI isn't back and connected within 3 minutes, the old version goes back on its own, the edit in the source folder is undone${p.repo ? " and nothing is committed" : ""}, and you get a DM.`,
            ...notes.map((n) => visible(n.replace(/[<>]/g, "'")).slice(0, 300)),
          ],
        },
      };
    return {
      ok: true,
      plan: {
        input: {
          action: "install",
          pack: p.name,
          pinned: { candidate: p.candidate, installed: p.installed },
        },
        shown: {
          kind: "pack_request",
          title: `${p.prev ? "Update" : "Install"} pack ${p.name}?${warned}`,
          summary: visible(summary),
          detail: card.text,
          run: p.prev ? "Update" : "Install",
        },
        reasons: [
          p.prev
            ? "The old folder is kept with the pack's backups (the newest few), and the change is audited by the pack's name and versions."
            : "The change is audited by the pack's name and version.",
          ...(p.repo ? [commitReason(p.repo)] : []),
          `FUSHI restarts about ${PACK_RESTART_DELAY_S} s after your tap to load it, and runs it on trial: if FUSHI isn't back and connected within 3 minutes, the old version goes back on its own${p.repo ? ", nothing is committed," : ""} and you get a DM.`,
          ...notes.map((n) => visible(n.replace(/[<>]/g, "'")).slice(0, 300)),
        ],
      },
    };
  }
}

/**
 * A change's source files backed up (owner decision 2026-12-11): each still the bytes the plan read, each
 * backup a dot-file beside it (`.<name>.pre-change-<time>.bak`) the pack's hash leaves out, or, with `into`
 * (a source in a git checkout, 2026-12-12), a copy at its own path under that folder in FUSHI's backups. With
 * each file's stamp, so its write refuses a file written meanwhile. On a failure, the backups made so far go.
 */
function backupSource(
  dir: string,
  edits: readonly SourceFileEdit[],
  now: Date,
  into?: string,
): { ok: true; edit: SourceEdit; stamps: string[] } | { ok: false; error: string } {
  const files: SourceEdit["files"] = [];
  const stamps: string[] = [];
  try {
    for (const e of edits) {
      const file = join(dir, e.path);
      const stampNow = stampOf(file);
      const st = lstatSync(file);
      if (!st.isFile()) throw new Error(`${e.path} isn't a regular file`);
      if (!readFileSync(file).equals(e.before)) throw new Error(`${e.path} changed since it was read`);
      const mode = st.mode & 0o777;
      let backup: string;
      if (into) {
        backup = join(into, e.path);
        mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
        writeFileSync(backup, e.before, { flag: "wx", mode });
      } else backup = writeBackupBeside(file, e.before, mode, "change", now, { hidden: true });
      files.push({ path: e.path, backup, base: sha256Of(e.before), after: sha256Of(e.after), mode });
      stamps.push(stampNow);
    }
  } catch (err) {
    if (into) rmSync(into, { recursive: true, force: true });
    else
      for (const f of files)
        try {
          unlinkSync(f.backup);
        } catch {}
    return { ok: false, error: errorText(err) };
  }
  return { ok: true, edit: { dir, ...(into ? { backups: into } : {}), files }, stamps };
}

/**
 * The commit a held trial makes (owner decision 2026-12-12, ./commit.ts), for a folder source in a git
 * checkout; else undefined. A change's as an install's: every file the version installs (each one that differs
 * from HEAD is committed), and the files it removed, so the repo's history matches what FUSHI runs. The bytes
 * come from FUSHI's installed copy, `installed`. The message's versions: the source's before and after a
 * change, the installed and new ones for an install.
 */
function commitPlanOf(p: Planned, installed: string): PackCommitPlan | undefined {
  if (!p.repo || !("dir" in p.source)) return undefined;
  const ch = p.change;
  return {
    dir: p.from,
    installed,
    repo: p.repo,
    pack: p.name,
    from: ch ? ch.version.from : (p.prev?.version ?? null),
    to: ch ? ch.version.to : p.next.version,
    what: ch ? packOpsPaths(ch.ops) : installWhat(p),
    files: [...p.files.keys()].sort().map((path) => ({
      path,
      sha256: sha256Of(p.files.get(path) as Buffer),
      mode: p.modes.get(path) ?? 0o644,
    })),
    removed: [...p.installedFiles.keys()].filter((k) => !p.files.has(k)).sort(),
  };
}

/** The files a plan's commit names, for the card's look at which hold uncommitted changes of the owner's. */
function commitPaths(p: Planned): string[] {
  return [...new Set([...p.files.keys(), ...p.installedFiles.keys()])].sort();
}

/** An install in one line for its commit: the tools it adds, changes and removes, by name only. */
function installWhat(p: Planned): string {
  const before = new Map((p.prev?.tools ?? []).map((t) => [t.name, manifestHash(t)]));
  const after = new Map(p.next.tools.map((t) => [t.name, manifestHash(t)]));
  const added = [...after.keys()].filter((n) => !before.has(n)).sort();
  const changed = [...after.keys()].filter((n) => before.has(n) && before.get(n) !== after.get(n)).sort();
  const removed = [...before.keys()].filter((n) => !after.has(n)).sort();
  const parts = [
    added.length > 0 ? `tools added: ${added.join(", ")}` : "",
    changed.length > 0 ? `changed: ${changed.join(", ")}` : "",
    removed.length > 0 ? `removed: ${removed.join(", ")}` : "",
  ].filter((x) => x !== "");
  return parts.length > 0 ? `install; ${parts.join("; ")}` : "install (no tool changed)";
}

/** The card's reason for a source in a git checkout: what FUSHI commits there, and how. */
function commitReason(repo: string): string {
  return `FUSHI will commit this in ${repoName(repo)} once the trial holds: every pack file the update installs that differs from the repo's last commit (and the ones it removes), from FUSHI's own copy, under the repo's own git identity, with no hooks and no signing, and never pushed. If the commit can't be made, the update stays, uncommitted, and you're told why.`;
}

/**
 * Writes a change's files into its source folder, each atomically and only if nothing wrote it since its
 * backup; then the source must hash as the version being installed. Why not (the caller undoes the edit),
 * or undefined.
 */
function writeSource(
  edit: SourceEdit,
  edits: readonly SourceFileEdit[],
  stamps: readonly string[],
  candidate: string,
): string | undefined {
  try {
    edits.forEach((e, k) => {
      const f = edit.files[k] as SourceEdit["files"][number];
      const file = join(edit.dir, e.path);
      writeFileAtomic(file, e.after, f.mode, { beforeRename: unchangedSince(file, stamps[k] as string) });
    });
    const now = filesHash(readPackDir(edit.dir, { files: MAX_PACK_FILES, bytes: MAX_PACK_BYTES }));
    if (now !== candidate) return "the source folder changed while FUSHI wrote the edit";
  } catch (err) {
    return errorText(err);
  }
  return undefined;
}

/** A source write's failure: its kind to the session, the error (it names the source's files) to the owner. */
function sourceRefusal(error: string, dir: string): Refusal {
  return {
    ok: false,
    reason: "the edit couldn't be written into the pack's source folder (nothing there was left changed)",
    detail: `the edit couldn't be written into ${dir}: ${error}`,
  };
}

function sha256Of(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

/** One file the version adds, changes or removes, as the Files list shows it. */
interface FileRow {
  path: string;
  op: "+" | "~" | "-";
  line: string;
  /** A text file's changes (added or changed), when not shown as fields elsewhere on the card. */
  diff?: { lines: string[]; plus: number; minus: number };
  /** Added or changed content that can't be shown as text (binary). */
  opaque?: boolean;
}

/** Files whose every field the card shows elsewhere: tools, policy, pack.yaml. */
const FIELDS_SHOWN = /^(?:pack\.yaml|policy\.yaml|tools\.yaml|skills\/[^/]+\/tools\.yaml)$/;

function fileRows(
  p: Planned,
  docsA: ReadonlyMap<string, string>,
  docsB: ReadonlyMap<string, string>,
  leftOut: ReadonlySet<string>,
): FileRow[] {
  const paths = [...new Set([...p.installedFiles.keys(), ...p.files.keys()])].sort();
  const rows: FileRow[] = [];
  for (const path of paths) {
    const a = p.installedFiles.get(path);
    const b = p.files.get(path);
    if (a !== undefined && b !== undefined && a.equals(b)) continue;
    const op = a === undefined ? "+" : b === undefined ? "-" : "~";
    const ta = textOf(a);
    const tb = textOf(b);
    const text = (a === undefined || ta !== undefined) && (b === undefined || tb !== undefined);
    const fields = FIELDS_SHOWN.test(path);
    const diff = op !== "-" && text && !fields ? textDiff(ta, tb, { loose: /\.md$/i.test(path) }) : undefined;
    const sizes =
      op === "+"
        ? size(b?.length ?? 0)
        : op === "-"
          ? size(a?.length ?? 0)
          : `${size(a?.length ?? 0)} → ${size(b?.length ?? 0)}`;
    const notes: string[] = [];
    if (diff) notes.push(`+${diff.plus} −${diff.minus} lines`);
    if (
      path.startsWith("knowledge/") &&
      path.toLowerCase().endsWith(".md") &&
      path !== "knowledge/index.md"
    ) {
      const doc = path.slice("knowledge/".length);
      const ca = docsA.get(doc);
      const cb = docsB.get(doc);
      notes.push(
        leftOut.has(doc.replace(/\.md$/i, ""))
          ? "doc, left out (see below)"
          : `doc, ${ca !== undefined && cb !== undefined && ca !== cb ? `${ca} → ${cb}` : (cb ?? ca ?? "?")}`,
      );
    }
    if (fields) notes.push("every field shown above");
    if (!text && op !== "-") notes.push("binary");
    rows.push({
      path,
      op,
      line: `${op} ${path}  ${sizes}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`,
      ...(diff ? { diff } : {}),
      ...(!text && op !== "-" ? { opaque: true } : {}),
    });
  }
  return rows;
}

/** A refusal names at most this many of the source's files, in the owner's detail. */
const REFUSAL_FILES_MAX = 20;

/** The kind of file a path is, in a session's words: never its name. */
function shownKind(path: string): string {
  if (path === "policy.yaml") return "its policy.yaml";
  if (path.startsWith("skills/")) return "a skill's file";
  if (path.startsWith("knowledge/")) return "a knowledge doc";
  return "a file in it";
}

/**
 * Why a source's files can't go on a card: a file name with an invisible character, or one in a skill's
 * file, a knowledge doc or policy.yaml (the text sessions are told, groups read, and the reply checks use).
 * The session hears the kind of file; the owner's detail names it, the line and the character.
 */
function invisibleProblem(files: ReadonlyMap<string, Buffer>): Refusal | undefined {
  for (const [path, buf] of files) {
    const inName = invisibleIn(path);
    if (inName)
      return {
        ok: false,
        reason:
          "a file name in the source holds an invisible or reordering character: a card shows every name as it is",
        detail: `a file name holds an invisible or reordering character (${inName.code}): ${visibleName(path)}`,
      };
    if (!(path.startsWith("skills/") || path.startsWith("knowledge/") || path === "policy.yaml")) continue;
    const t = textOf(buf);
    const at = t === undefined ? undefined : invisibleIn(t);
    if (at)
      return {
        ok: false,
        reason: `${shownKind(path)} holds an invisible or reordering character: a skill's files, knowledge docs and policy.yaml must be plain text a card shows as it is`,
        detail: `${visibleName(path)} line ${at.line} holds an invisible or reordering character (${at.code})`,
      };
  }
  return undefined;
}

/** A pack's policy.yaml as the loader reads it, or undefined (none, or one that doesn't parse). */
function policyOf(files: ReadonlyMap<string, Buffer>): PolicyFile | undefined {
  const b = files.get("policy.yaml");
  if (b === undefined) return undefined;
  try {
    const r = PolicyFile.safeParse(parse(b.toString("utf8")) ?? {});
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An added tool's opening block (owner decision 2026-12-11): what it runs, who it acts as, what it reaches
 * and that each was copied from its `like` tool, what the session fills in freely (free text first, with
 * its size), that each call asks the owner, and the description sessions are told, whole.
 */
function authoredLines(op: AddToolOp, t: ToolSpec): string[] {
  const like = code(op.like);
  const identity = identityFlags(t.command);
  const reach = [
    t.hosts.length > 0
      ? `Reaches ${t.hosts.map(code).join(", ")}${t.keychain ? " and the login Keychain (FUSHI's own Claude login is there)" : ""}`
      : t.keychain
        ? "Reaches the login Keychain (FUSHI's own Claude login is there)"
        : "Reaches no host",
    ...(t.credentials ? [`reads your credentials ${t.credentials.map(code).join(", ")}`] : []),
    ...((t.writable ?? []).length > 0 ? [`writes ${(t.writable ?? []).map(code).join(", ")}`] : []),
    ...(t.env.length > 0 ? [`passes ${t.env.map(code).join(", ")} from fushid's environment`] : []),
  ].join("; ");
  const rank = (type: string) =>
    type === "string" ? 0 : type === "pattern" ? 1 : type === "expression" ? 2 : 3;
  const fills = Object.entries(t.args)
    .map(([k, a], i) => ({ k, a, i }))
    .sort((x, y) => rank(x.a.type) - rank(y.a.type) || x.i - y.i)
    .map(({ k, a }) => {
      const what =
        a.type === "string"
          ? `free text, up to ${a.maxLen} characters, ${a.noNewlines ? "one line" : "several lines"}`
          : a.type === "pattern"
            ? `text matching its pattern, up to ${a.maxLen} characters`
            : a.type === "expression"
              ? `an expression, up to ${a.maxLength} characters`
              : a.type === "enum"
                ? `one of ${a.values.join(", ")}`
                : a.type === "int"
                  ? `a whole number from ${a.min} to ${a.max}`
                  : a.type === "duration"
                    ? `a duration up to ${a.max}`
                    : a.type === "repo"
                      ? "a registered repo"
                      : "a commit hash";
      return `${code(k)} (${what}${a.optional ? ", optional" : ""})`;
    });
  return [
    `**A session wrote this tool, like ${like}. What it does:**`,
    ...item(`- ⚠ Runs ${code(t.command.join(" "))}.`),
    ...item(
      identity.length > 0
        ? `- ⚠ Acts as ${identity.map(code).join(" ")}, the identity ${like} uses.`
        : `- ⚠ Has no identity flag, as ${like} has none: it acts as its program's default identity.`,
    ),
    ...item(
      `- ⚠ ${reach}${op.copy.length > 0 ? `: each copied from ${like}, which runs the same program` : `: it copies nothing from ${like}`}.`,
    ),
    ...item(`- ⚠ The session fills in: ${fills.length > 0 ? fills.join(", ") : "nothing (no arguments)"}.`),
    ...item(
      "- Asks you before each call, with the exact arguments. Owner DM only. Its results mark the conversation (user-level): only you can make it clean, by editing its class yourself or pinning it in config.yaml's `sessions.taint`.",
    ),
    ...item(`- Sessions are told: "${t.description}"`),
  ];
}

/** A retrying tool's `writable` folders, as its retry warning ends: it writes them on each try. */
function retryWrites(t: ToolSpec): string {
  const w = t.writable ?? [];
  return w.length > 0 ? `, and writes ${w.map(code).join(", ")} on each try` : "";
}

/** A new tool in one warning line: what it runs and as whom, where it reaches, who uses it, what it gets. */
function newToolLine(t: ToolSpec): string {
  const identity = identityFlags(t.command);
  const program = programEnvNames(t.programEnv);
  return [
    `runs ${code(t.command[0] ?? "")}`,
    identity.length > 0 ? `acting as ${identity.map(code).join(" ")}` : "with no identity flag",
    t.hosts.length > 0 ? `reaches ${t.hosts.map(code).join(", ")}` : "reaches no host",
    `for ${t.profiles.join(", ")}${t.profiles.includes("group") ? " (groups can use it)" : ""}`,
    ...((t.writable ?? []).length > 0 ? [`writes ${(t.writable ?? []).map(code).join(", ")}`] : []),
    ...(t.keychain ? ["reaches the login Keychain (FUSHI's own Claude login is there)"] : []),
    ...(t.credentials ? [`reads your credentials ${t.credentials.map(code).join(", ")}`] : []),
    ...(t.env.length > 0 ? [`passes ${t.env.map(code).join(", ")} from fushid's environment`] : []),
    ...(program ? [`runs with program env ${program}`] : []),
    ...(t.role ? [`serves the role ${code(t.role)}`] : []),
    ...(t.passthrough ? ["a passthrough tool (the session passes its arguments)"] : []),
    ...(t.risky ? ["asks you before each call"] : []),
    ...(t.retry
      ? [
          `runs again on its own up to ${t.retry.attempts} times when a failure names ${t.retry.on.map(code).join(", ")}${retryWrites(t)}`,
        ]
      : []),
    ...Object.entries(t.args).flatMap(([k, a]) =>
      a.type === "pattern" && a.knownLink === true
        ? [`a successful call vouches for ${code(k)}'s URL (replies keep it clickable)`]
        : [],
    ),
    ...(t.outputLinks ? [`its output link at ${code(t.outputLinks.path)} stays clickable in replies`] : []),
    `${t.dataClass} data`,
  ].join(", ");
}

interface ObservedAddition {
  tool: string;
  kind: "host" | "write";
  added: string;
  exact: boolean;
  /** Whether the owner's own typed words named this exact added host/pattern or folder verbatim (F8(b)). */
  typedByOwner: boolean;
  obs: BlockedObservation;
  /** Other distinct stored observations of the same (tool, kind) in ToolHealth's full record (F5). */
  othersForTool: readonly BlockedObservation[];
}

interface ObservedOpMatch {
  where: string;
  obs: BlockedObservation;
  typedByOwner: boolean;
}

const HOST_ASK = /\b(hosts?|domains?|endpoints?|network|egress|proxy|urls?)\b|域名|主机|网络|外网|代理|接口/i;
const WRITE_ASK =
  /\b(writable|writes?|writing|folders?|dirs?|directories|paths?|caches?)\b|可写|写入|写权限|目录|文件夹|路径|缓存/i;
/** Affirmative change verbs required in the same clause as the tool and host/folder word (V3). */
const CHANGE_VERB_EN =
  "add|adding|allow|allowing|permit|permitting|grant|granting|enable|enabling|unblock|unblocking|fix|fixing|open|opening|whitelist|whitelisting|allowlist|allowlisting|authorize|authorizing|authorise|authorising|include|including|update|updating|change|changing|set|setting|let|give|giving|configure|configuring|declare|declaring";
const CHANGE_VERB_CJK =
  "添加|加上|加一下|增加|加|允许|放行|开放|开通|授权|修复|修一下|修好|修|修改|改一下|改|更新|设置|配置|给|让|帮|解封|解除";
const CHANGE_VERB = new RegExp(`\\b(?:${CHANGE_VERB_EN})\\b|${CHANGE_VERB_CJK}`, "i");
const CLAUSE_SPLIT = /[.!?;,\n。！？；，—–:]+|\b(?:but|instead|however)\b/i;
const CLAUSE_NEGATION =
  /\b(?:\w+n['’]t|no|not|never|cannot|can not|keep|leave|unchanged|as is|as they are|is fine|are fine|looks fine|skip|ignore|stop|block|deny|forbid|refuse|prevent|without|except|hold off)\b|不要|别|勿|不用|(?<!能)不能|不可|不行|不想|不希望|不必|不需要|不加|不改|不许|不让|禁止|拒绝|保持|不变|没问题|无需|不用加|不用改|除了|跳过/i;
const WH_QUESTION =
  /\b(?:why|what|which|who|where|when|how|whether)\b|为什么|为何|怎么会|怎么|什么|哪个|哪些|是否/i;
const CLAUSE_QUESTION =
  /[?？]|^\s*(?:why|what|which|who|where|when|how|whether|does|do|did|is|are|was|were|can|could|would|should|will|may|might)\b|\b(?:why|what|which|whether)\b|为什么|为何|怎么会|什么|哪个|哪些|是否|吗$|呢$/i;
/**
 * Polite requests phrased as questions or softened with "please" (W3): e.g. "can you add …?",
 * "could you fix …?", "would you allow …?", "please allow …" (and CJK equivalents). Requires the
 * polite lead-in to be followed by a change verb so information-seeking questions like
 * "can you tell me what host …?" or "can you check if we should allow …?" stay refused.
 */
const POLITE_REQUEST = new RegExp(
  `^(?:(?:please\\s+)?(?:can|could|would)\\s+you(?:\\s+(?:please|just|also|kindly|go\\s+ahead\\s+and|help(?:\\s+me)?(?:\\s+to)?))*\\s+(?:${CHANGE_VERB_EN})\\b|please\\s+(?:(?:just|also|kindly|go\\s+ahead\\s+and)\\s+)*(?:${CHANGE_VERB_EN})\\b)|^(?:请|麻烦|能不能|能否|可以)\\s*(?:(?:帮我|帮忙|顺便|直接|先|也)\\s*)*(?:(?:${CHANGE_VERB_CJK})|把[^，。？！?]{1,40}(?:${CHANGE_VERB_CJK}))`,
  "i",
);

function isPoliteRequest(clause: string): boolean {
  return !WH_QUESTION.test(clause) && POLITE_REQUEST.test(clause);
}

function isRefusedQuestion(clause: string, questionSentence: boolean): boolean {
  if (!questionSentence && !CLAUSE_QUESTION.test(clause)) return false;
  return !isPoliteRequest(clause);
}

function obsOriginPhrase(obs: BlockedObservation): string {
  return obs.origin ? `a call from ${originWords(obs.origin)}` : "an earlier call (origin unknown)";
}

/**
 * Splits owner messages into clauses while remembering whether the enclosing sentence ended in `?`/`？`
 * (V3, W3) so real questions stay refused even across commas while polite question-form requests count.
 */
function ownerClauses(owner: readonly string[]): Array<{ text: string; question: boolean }> {
  const out: Array<{ text: string; question: boolean }> = [];
  for (const msg of owner) {
    for (const sent of msg.split(/(?<=[.!?\n。！？])/)) {
      const trimmed = sent.trim();
      if (trimmed.length === 0) continue;
      const question = /[?？]$/.test(trimmed);
      for (const clause of trimmed.split(CLAUSE_SPLIT)) {
        const c = clause.trim();
        if (c.length > 0) out.push({ text: c, question });
      }
    }
  }
  return out;
}

/**
 * Whether a single clause names `tool` (F8(c)). Multi-part identifiers (`doc_comment`, `acme-stats`) match
 * as whole words; plain single-word tool names (`search`, `read`, `comment`) must appear in backticks, as a
 * possessive (`search's`), next to `tool` (`tool search` / `search tool`), or in CJK tool phrasing so
 * ordinary prose never accidentally names them.
 */
function toolMentionedInClause(clause: string, tool: string): boolean {
  const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (tool.includes("_") || tool.includes("-")) {
    return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, "i").test(clause);
  }
  return (
    new RegExp(`\`${escaped}\``, "i").test(clause) ||
    new RegExp(`(?<![a-z0-9_-])${escaped}'s(?![a-z0-9_-])`, "i").test(clause) ||
    new RegExp(`\\btool\\s+${escaped}(?![a-z0-9_-])|(?<![a-z0-9_-])${escaped}\\s+tool\\b`, "i").test(
      clause,
    ) ||
    new RegExp(
      `(?:给|把|让|帮|修一下|修改)\\s*${escaped}(?![a-z0-9_-])|(?<![a-z0-9_-])${escaped}\\s*(?:的|工具)`,
      "i",
    ).test(clause)
  );
}

function ownerMentionsTool(owner: readonly string[], tool: string): boolean {
  return ownerClauses(owner).some(
    ({ text, question }) =>
      !CLAUSE_NEGATION.test(text) && !isRefusedQuestion(text, question) && toolMentionedInClause(text, tool),
  );
}

/**
 * Whether the owner's own typed words affirmatively ask to change hosts/domains (for `host`) or writable
 * folders/paths (for `write`) on the named `tool` in the same non-negated clause with an explicit action
 * verb (F8(c), V3, W3). Polite requests phrased as questions (`can/could/would you` or `please` + action
 * verb) count; general requests, refusals, keep-unchanged statements, and real questions return false.
 */
export function ownerAskedForObserved(
  kind: "host" | "write",
  owner: readonly string[],
  tool: string,
): boolean {
  const ask = kind === "host" ? HOST_ASK : WRITE_ASK;
  return ownerClauses(owner).some(
    ({ text, question }) =>
      !CLAUSE_NEGATION.test(text) &&
      !isRefusedQuestion(text, question) &&
      CHANGE_VERB.test(text) &&
      toolMentionedInClause(text, tool) &&
      ask.test(text),
  );
}

/**
 * Whether any text in `texts` mentions `host` (or a host pattern such as `*.example.com`) verbatim, allowing
 * a sentence-ending period not followed by another label character (F8(a)).
 */
export function textMentionsHost(texts: readonly string[], host: string): boolean {
  const needle = host.trim().toLowerCase();
  if (needle.length === 0) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![a-z0-9.*-])${escaped}(?![a-z0-9-]|\\.[a-z0-9-])`, "i");
  return texts.some((m) => re.test(m));
}

function resolveWritable(written: string, home: string): string {
  const expanded = written === "~" ? home : written.startsWith("~/") ? join(home, written.slice(2)) : written;
  return resolve(expanded);
}

/** Whether any text in `texts` mentions a writable folder path verbatim (raw, resolved, or tilde form). */
export function textMentionsPath(
  texts: readonly string[],
  written: string,
  absPath: string,
  home: string,
): boolean {
  const variants = new Set([written, absPath, tildeOf(absPath, home)]);
  for (const v of variants) {
    if (v.length === 0) continue;
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![a-z0-9._/~-])${escaped}(?![a-z0-9_/~-]|\\.[a-z0-9_-])`, "i");
    if (texts.some((m) => re.test(m))) return true;
  }
  return false;
}

function findObservedAdditions(
  addedTools: readonly string[],
  changedTools: readonly string[],
  prevTools: ReadonlyMap<string, ToolSpec>,
  nextTools: ReadonlyMap<string, ToolSpec>,
  editor: EditorMark,
  allObs: readonly BlockedObservation[],
  home: string,
  ops?: readonly PackOp[],
): Map<string, ObservedAddition> {
  const out = new Map<string, ObservedAddition>();
  const owner = editor.owner ?? [];
  const hostObs = allObs.filter((o) => o.kind === "host");
  const writeObs = allObs.filter((o) => o.kind === "write");

  const preferOrigin = (list: readonly BlockedObservation[]): BlockedObservation | undefined =>
    // If multiple distinct observations match a wider pattern, surface a non-clean origin first so the card
    // never hides a steered source behind a clean one.
    list.find((o) => !isCleanOwnerOrigin(o.origin)) ?? list[0];

  const matchHost = (
    tool: string,
    added: string,
  ): { obs: BlockedObservation; exact: boolean } | undefined => {
    const norm = normaliseHost(added);
    const matching = hostObs.filter((o) => hostMatches(o.value, added));
    if (matching.length === 0) return undefined;
    const pick =
      matching.find((o) => o.tool === tool && o.value === norm) ??
      preferOrigin(matching.filter((o) => o.tool === tool)) ??
      matching.find((o) => o.value === norm) ??
      preferOrigin(matching);
    return pick ? { obs: pick, exact: pick.value === norm } : undefined;
  };

  const matchWrite = (tool: string, abs: string): { obs: BlockedObservation; exact: boolean } | undefined => {
    const matching = writeObs.filter((o) => insideFs(o.value, abs));
    if (matching.length === 0) return undefined;
    const pick =
      matching.find((o) => o.tool === tool && sameFsPath(o.value, abs)) ??
      preferOrigin(matching.filter((o) => o.tool === tool)) ??
      matching.find((o) => sameFsPath(o.value, abs)) ??
      preferOrigin(matching);
    return pick ? { obs: pick, exact: pick.value === abs } : undefined;
  };

  const checkTool = (n: string, prevHosts: readonly string[], prevWritable: readonly string[]) => {
    const b = nextTools.get(n);
    if (!b) return;
    for (const h of b.hosts.filter((x) => !prevHosts.includes(x))) {
      const m = matchHost(n, h);
      if (!m) continue;
      // F8(b): always record the match even when the owner typed it so the card still shows provenance;
      // F4: check `typedByOwner` against `h` itself (never the narrower `m.obs.value`).
      const typedByOwner = textMentionsHost(owner, h);
      const othersForTool =
        m.obs.tool === n ? hostObs.filter((o) => o.tool === n && o.value !== m.obs.value) : [];
      out.set(`host\0${n}\0${h}`, {
        tool: n,
        kind: "host",
        added: h,
        exact: m.exact,
        typedByOwner,
        obs: m.obs,
        othersForTool,
      });
    }
    for (const w of (b.writable ?? []).filter((x) => !prevWritable.includes(x))) {
      const abs = resolveWritable(w, home);
      const m = matchWrite(n, abs);
      if (!m) continue;
      const typedByOwner = textMentionsPath(owner, w, abs, home);
      const othersForTool =
        m.obs.tool === n ? writeObs.filter((o) => o.tool === n && !sameFsPath(o.value, m.obs.value)) : [];
      out.set(`write\0${n}\0${w}`, {
        tool: n,
        kind: "write",
        added: w,
        exact: m.exact,
        typedByOwner,
        obs: m.obs,
        othersForTool,
      });
    }
  };

  for (const n of changedTools) {
    const a = prevTools.get(n);
    checkTool(n, a?.hosts ?? [], a?.writable ?? []);
  }
  for (const n of addedTools) {
    const addOp = ops?.find((o): o is AddToolOp => o.op === "add_tool" && o.tool === n);
    const like = addOp ? prevTools.get(addOp.like) : undefined;
    checkTool(
      n,
      addOp?.copy.includes("hosts") ? (like?.hosts ?? []) : [],
      addOp?.copy.includes("writable") ? (like?.writable ?? []) : [],
    );
  }
  return out;
}

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === "string") {
    if (v.length > 0) out.push(v);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) collectStrings(x, out);
    return;
  }
  if (v !== null && typeof v === "object") {
    for (const x of Object.values(v)) collectStrings(x, out);
  }
}

/**
 * Scans non-host/non-writable pack operations (env values, arg defaults/enums, command literals, policy,
 * knowledge doc edits, new tool fields) for any observed host or writable folder string (N4).
 */
function findObservedOpValues(
  ops: readonly PackOp[],
  allObs: readonly BlockedObservation[],
  owner: readonly string[],
  home: string,
): ObservedOpMatch[] {
  const out: ObservedOpMatch[] = [];
  const seen = new Set<string>();
  const scan = (where: string, strings: readonly string[], skipIn?: string) => {
    if (strings.length === 0) return;
    for (const o of allObs) {
      const key = `${where}\0${o.kind}\0${o.value}`;
      if (seen.has(key)) continue;
      if (o.kind === "host") {
        if (!textMentionsHost(strings, o.value)) continue;
        if (skipIn !== undefined && textMentionsHost([skipIn], o.value)) continue;
        seen.add(key);
        out.push({ where, obs: o, typedByOwner: textMentionsHost(owner, o.value) });
      } else {
        const tilde = tildeOf(o.value, home);
        if (!textMentionsPath(strings, tilde, o.value, home)) continue;
        if (skipIn !== undefined && textMentionsPath([skipIn], tilde, o.value, home)) continue;
        seen.add(key);
        out.push({ where, obs: o, typedByOwner: textMentionsPath(owner, tilde, o.value, home) });
      }
    }
  };

  for (const op of ops) {
    if (op.op === "remove_tool") continue;
    if (op.op === "edit_doc") {
      scan(op.doc, [op.value], op.find);
      continue;
    }
    if (op.op === "add_tool") {
      const strings: string[] = [];
      collectStrings(op.value, strings);
      scan(`add_tool ${op.tool}`, strings);
      continue;
    }
    if (op.op === "unset" || op.op === "drop") continue;
    // Skip tool `hosts` and `writable`, which `findObservedAdditions` checks against the resolved diff.
    if (op.tool !== undefined && (op.path[0] === "hosts" || op.path[0] === "writable")) continue;
    const where = `${op.tool ? `tools[${op.tool}]` : (op.file ?? "pack")}.${op.path.join(".")}`;
    const strings: string[] = [];
    collectStrings(op.value, strings);
    scan(where, strings);
  }
  return out;
}

function observedGuardProblem(
  observed: ReadonlyMap<string, ObservedAddition> | undefined,
  observedOps: readonly ObservedOpMatch[],
  editor: EditorMark,
  home: string,
): string | undefined {
  const owner = editor.owner ?? [];
  for (const a of observed?.values() ?? []) {
    if (a.typedByOwner) continue;
    const what = a.kind === "host" ? "host" : "writable folder";
    const plural = a.kind === "host" ? "hosts" : "writable folders";
    const shownObs = a.kind === "write" ? tildeOf(a.obs.value, home) : a.obs.value;
    const provenance = `${obsOriginPhrase(a.obs)}, ${formatObservedAt(a.obs.at)}`;
    // F4: an observation only authorises the exact observed host or folder, never a covering wildcard,
    // parent domain or parent folder (even if the owner typed the narrower observed value).
    if (!a.exact)
      return `observed ${what} \`${shownObs}\` (${provenance}) doesn't allow wider pattern \`${a.added}\`: add only the exact observed ${what} \`${shownObs}\`, or call \`give_up\` asking the owner to type \`${a.added}\` in their own words`;
    if (a.obs.tool !== a.tool)
      return `observed ${what} \`${shownObs}\` (${provenance}) was recorded for \`${a.obs.tool}\`, not \`${a.tool}\`: don't copy one tool's observation onto another`;
    if (!ownerMentionsTool(owner, a.tool))
      return `the owner's words didn't name \`${a.tool}\` (or \`${shownObs}\`): don't add observed ${what} \`${a.added}\` (${provenance}) to \`${a.tool}\`. Call \`give_up\` quoting \`${shownObs}\` and its origin and asking the owner to confirm adding it to \`${a.tool}\` in their own words`;
    if (!ownerAskedForObserved(a.kind, owner, a.tool))
      return `the owner's words didn't ask to change ${plural} on \`${a.tool}\`: don't add observed ${what} \`${a.added}\` (${provenance}). Call \`give_up\` quoting \`${shownObs}\` and its origin and asking the owner to confirm adding it to \`${a.tool}\` in their own words`;
    // F5: when multiple distinct observations exist for this (tool, kind) and the owner didn't name the
    // exact host/folder, refuse so the owner sees every candidate with its origin and picks the right one.
    if (a.othersForTool.length > 0) {
      const candidates = [a.obs, ...a.othersForTool]
        .map((o) => {
          const v = a.kind === "write" ? tildeOf(o.value, home) : o.value;
          return `\`${v}\` (${obsOriginPhrase(o)}, ${formatObservedAt(o.at)})`;
        })
        .join(", ");
      return `more than one blocked ${what} was observed for \`${a.tool}\` (${candidates}), and the owner's words didn't name which one: don't guess or add them all. Call \`give_up\` listing those candidates and their origins so the owner can type the exact ${what} they want`;
    }
  }
  // N4: never copy an observed host or folder into a non-host/non-writable op unless the owner typed it.
  for (const m of observedOps) {
    if (m.typedByOwner) continue;
    const what = m.obs.kind === "host" ? "host" : "writable folder";
    const shownObs = m.obs.kind === "write" ? tildeOf(m.obs.value, home) : m.obs.value;
    return `observed ${what} \`${shownObs}\` (${obsOriginPhrase(m.obs)}) cannot be written into \`${m.where}\` unless the owner typed \`${shownObs}\` in their own words. Call \`give_up\` quoting \`${shownObs}\` and asking the owner to confirm in their own words`;
  }
  return undefined;
}

/** A changed tool's warning lines: each field whose change widens it (or narrows its checks). */
function toolWarnings(
  n: string,
  a: ToolSpec,
  b: ToolSpec,
  widens: string[],
  warns: string[],
  observed?: ReadonlyMap<string, ObservedAddition>,
  editor?: EditorMark,
  home: string = homedir(),
): void {
  const owner = editor?.owner ?? [];
  const looser = Object.entries(b.args).flatMap(([k, spec]) => {
    const why = argLoosening(a.args[k], spec);
    return why.length > 0 ? [`${code(k)} (${why.join("; ")})`] : [];
  });
  if (looser.length > 0) widens.push(`Tool ${code(n)} accepts more: ${looser.join(", ")}.`);
  if (a.description !== b.description)
    warns.push(
      `Tool ${code(n)}'s description changes: sessions are told differently when and how to use it (its lines below).`,
    );
  for (const h of b.hosts.filter((x) => !a.hosts.includes(x))) {
    const src = observed?.get(`host\0${n}\0${h}`);
    if (src) {
      const from = obsOriginPhrase(src.obs);
      const at = formatObservedAt(src.obs.at);
      const note = src.typedByOwner
        ? src.exact
          ? `FUSHI also saw ${from} try it at ${at}`
          : `covers ${code(src.obs.value)}, which FUSHI also saw ${from} try at ${at}`
        : `${from} tried it at ${at}; not in your typed words`;
      widens.push(`Tool ${code(n)} may reach ${code(h)} (${note}).`);
    } else if (editor && !textMentionsHost(owner, h)) {
      widens.push(`Tool ${code(n)} may reach ${code(h)} (not in your typed words).`);
    } else {
      widens.push(`Tool ${code(n)} may reach ${code(h)}.`);
    }
  }
  for (const pr of b.profiles.filter((x) => !a.profiles.includes(x)))
    widens.push(
      `Tool ${code(n)} is offered to ${pr} sessions${pr === "group" ? " (groups can use it)" : ""}.`,
    );
  for (const w of (b.writable ?? []).filter((x) => !(a.writable ?? []).includes(x))) {
    const src = observed?.get(`write\0${n}\0${w}`);
    if (src) {
      const from = obsOriginPhrase(src.obs);
      const at = formatObservedAt(src.obs.at);
      const shownObs = tildeOf(src.obs.value, home);
      const note = src.typedByOwner
        ? src.exact
          ? `FUSHI also saw ${from} try it at ${at}`
          : `covers ${code(shownObs)}, which FUSHI also saw ${from} try at ${at}`
        : `${from} tried it at ${at}; not in your typed words`;
      widens.push(`Tool ${code(n)} may write ${code(w)} (${note}).`);
    } else if (editor && !textMentionsPath(owner, w, resolveWritable(w, home), home)) {
      widens.push(`Tool ${code(n)} may write ${code(w)} (not in your typed words).`);
    } else {
      widens.push(`Tool ${code(n)} may write ${code(w)}.`);
    }
  }
  if (!a.keychain && b.keychain)
    widens.push(`Tool ${code(n)} may reach the login Keychain (FUSHI's own Claude login is there).`);
  for (const c of (b.credentials ?? []).filter((x) => !(a.credentials ?? []).includes(x)))
    widens.push(`Tool ${code(n)} may read your credentials ${code(c)}.`);
  if (a.dataClass === "user-level" && b.dataClass !== "user-level")
    widens.push(
      `Tool ${code(n)}'s results are now ${b.dataClass} data (were user-level): they no longer mark sessions, and group sessions may get them.`,
    );
  const env = b.env.filter((x) => !a.env.includes(x));
  if (env.length > 0)
    widens.push(`Tool ${code(n)} now passes ${env.map(code).join(", ")} from fushid's environment.`);
  // Its program's fixed environment: one warning per program (`programEnvWarnings`).
  const ia = identityFlags(a.command);
  const ib = identityFlags(b.command);
  if (!isDeepStrictEqual(ia, ib))
    widens.push(
      `Tool ${code(n)} now acts as ${ib.length > 0 ? ib.map(code).join(" ") : "its program's default identity (no identity flag)"}; it acted as ${ia.length > 0 ? ia.map(code).join(" ") : "the default (no identity flag)"}.`,
    );
  if (!isDeepStrictEqual(a.passthrough, b.passthrough)) {
    if (b.passthrough)
      widens.push(
        `Tool ${code(n)} ${a.passthrough ? "changes its passthrough rules" : "becomes a passthrough tool"}: the session passes the program's arguments itself, within those rules.`,
      );
    else warns.push(`Tool ${code(n)} is no longer a passthrough tool.`);
  }
  if (
    b.retry &&
    (!a.retry || b.retry.attempts > a.retry.attempts || b.retry.on.some((t) => !a.retry?.on.includes(t)))
  )
    widens.push(
      `Tool ${code(n)} runs again on its own up to ${b.retry.attempts} times when a failure names ${b.retry.on.map(code).join(", ")}${retryWrites(b)}${a.retry ? ` (was up to ${a.retry.attempts}, on ${a.retry.on.map(code).join(", ")})` : ""}.`,
    );
  for (const [k, spec] of Object.entries(b.args))
    if (spec.type === "pattern" && spec.knownLink === true) {
      const was = a.args[k];
      if (!(was?.type === "pattern" && was.knownLink === true))
        widens.push(
          `Tool ${code(n)}'s argument ${code(k)} comes to vouch for its URL: after a successful call, replies keep that URL clickable, even in a conversation that read outside content.`,
        );
    }
  if (b.outputLinks && !isDeepStrictEqual(a.outputLinks, b.outputLinks))
    widens.push(
      `Tool ${code(n)}'s output link at ${code(b.outputLinks.path)} (hosts matching ${code(b.outputLinks.host)}) stays clickable in replies after a successful call, even in a conversation that read outside content.`,
    );
  if (!isDeepStrictEqual(a.errorTokens?.from, b.errorTokens?.from) && b.errorTokens)
    warns.push(
      `Tool ${code(n)} looks for its error tokens in ${b.errorTokens.from === "stderr" ? "stderr" : b.errorTokens.from.map(code).join(", ")} of a failure.`,
    );
  if (a.risky && !b.risky)
    widens.push(`Tool ${code(n)} no longer asks you before each call (risky dropped).`);
  if (!a.risky && b.risky) warns.push(`Tool ${code(n)} now asks you before each call (risky).`);
  if (a.role !== b.role) {
    if (b.role)
      widens.push(
        `Tool ${code(n)} now serves the role ${code(b.role)}${a.role ? ` (was ${code(a.role)})` : ""}: fushid runs it itself for that role.`,
      );
    else warns.push(`Tool ${code(n)} no longer serves the role ${code(a.role as string)}.`);
  }
}

/**
 * A tool's own manifest hash: its spec without the fixed environment its program gets from pack.yaml
 * (`programEnv`), which `programEnvWarnings` reports once per program. The manifest hash itself keeps it.
 */
function ownHash(t: ToolSpec): string {
  const { programEnv: _programEnv, ...own } = t;
  return manifestHash(own as ToolSpec);
}

/**
 * One warning per program whose fixed environment (pack.yaml `programs.<p>.env`) changes for the tools that
 * run it in both versions: the variables set, changed or removed, by name (the values are under pack.yaml),
 * and how many of the pack's tools run with it. A new tool's own warning names its program's variables.
 */
function programEnvWarnings(
  prev: ReadonlyMap<string, ToolSpec>,
  next: ReadonlyMap<string, ToolSpec>,
): string[] {
  const by = new Map<string, { names: Map<string, "set" | "changed" | "removed">; tools: number }>();
  for (const [n, b] of next) {
    const a = prev.get(n);
    if (!a) continue;
    const pa = a.programEnv ?? {};
    const pb = b.programEnv ?? {};
    const names = [...new Set([...Object.keys(pa), ...Object.keys(pb)])].filter((k) => pa[k] !== pb[k]);
    if (names.length === 0) continue;
    const program = programBase(b.command[0] ?? "");
    const entry = by.get(program) ?? { names: new Map(), tools: 0 };
    for (const k of names)
      if (!entry.names.has(k))
        entry.names.set(k, pa[k] === undefined ? "set" : pb[k] === undefined ? "removed" : "changed");
    entry.tools += 1;
    by.set(program, entry);
  }
  return [...by]
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([program, { names, tools }]) => {
      const what = [...names]
        .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
        .map(([k, how]) => `${code(k)} ${how}`)
        .join(", ");
      return `Program ${code(program)}'s fixed environment changes for the ${tools} tool${tools === 1 ? "" : "s"} of this pack that run${tools === 1 ? "s" : ""} it: ${what} (the values under pack.yaml).`;
    });
}

/** A changed tool in one summary line: who it acts as, its environment, who uses it, and what changes. */
function changedToolLine(a: ToolSpec, b: ToolSpec, taint: string | undefined): string {
  const identity = identityFlags(b.command);
  const program = programEnvNames(b.programEnv);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) =>
      k !== "packHash" &&
      !isDeepStrictEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
  return [
    `acts as ${identity.length > 0 ? identity.map(code).join(" ") : "its program's default (no identity flag)"}`,
    `env ${b.env.length > 0 ? b.env.map(code).join(", ") : "none"}`,
    `program env ${program ?? "none"}`,
    `for ${b.profiles.join(", ")}`,
    `changes ${keys.join(", ")}`,
    ...(taint?.startsWith("clean pin LAPSES") ? ["its clean pin lapses"] : []),
  ].join("; ");
}

/** The tool's taint setting (`sessions.taint.tools`), and whether a clean pin lapses with the new version. */
function pinNote(
  pack: string,
  name: string,
  next: ToolSpec,
  taint: Readonly<Record<string, "mark" | { mode: "clean"; hash: string }>>,
  prev?: ToolSpec,
): string | undefined {
  const entry = taint[`${pack}/${name}`];
  if (entry === undefined) return undefined;
  if (entry === "mark") return "mark (your setting)";
  const h = taintHash(next);
  if (entry.hash === h) return `clean (your pin, ${h})`;
  return `clean pin LAPSES: your pin is for ${entry.hash}, this version is ${h}${prev ? ` (was ${taintHash(prev)})` : ""}; its results mark sessions again until you pin the new hash yourself`;
}

/** An entry of the packs folder named as a pack: a real folder, a link, or something else. */
interface PackEntry {
  name: string;
  kind: "folder" | "link" | "other";
}

/** The packs folder's entries named as a pack (a link or a file too: the loader refuses those), sorted. */
function packEntries(home: string): PackEntry[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter((e) => PACK_NAME.test(e.name))
      .map(
        (e): PackEntry => ({
          name: e.name,
          kind: e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : "other",
        }),
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}

/** An error's message, whatever was thrown. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A detail with the scratch folder's random name (as made, and as its real path) put as `as`. */
function scratchScrub(scratch: string, as: string): (text: string) => string {
  let real = scratch;
  try {
    real = realpathSync.native(scratch);
  } catch {}
  return (text) => text.split(real).join(as).split(scratch).join(as);
}

/**
 * Why a pack folder didn't read, in fushid's words only: the reader's message names the file, and a file's
 * name is the folder's own text.
 */
function readProblem(err: unknown): string {
  // By the refusal's kind, never its words: a long path cuts the message before its end.
  switch (packFaultOf(err)) {
    case "files-many":
    case "files-big":
      // fushid's own words with only its limits: "more than 2000 files", "its files come to over 20 MiB".
      return (err as Error).message;
    case "files-link":
      return PACK_FAULTS["files-link"];
    case "files-irregular":
      return PACK_FAULTS["files-irregular"];
    default:
      return "a file in it can't be read";
  }
}

/** An install record's source in words. */
function recordWhere(r: InstalledFrom): string {
  return "dir" in r.from
    ? sourceWhere({ dir: r.from.dir })
    : `${sourceWhere({ source: r.from.source, path: r.from.path })} at ${r.from.commit.slice(0, 12)}`;
}

/** The `config_request` input that registers `source` for pack `name`, as JSON. */
function registerChange(name: string, source: PackSource | { dir: string }): string {
  return JSON.stringify({
    action: "change",
    file: "config",
    ops: [{ op: "set", path: ["packSources", name], value: source }],
  });
}

/** A program's name as `show` gives it: its base name, when that is a plain one. */
const PLAIN_PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** A fixed word `show` gives of a tool's command: what `help`'s words take. */
const PLAIN_WORDS_MAX = 6;
/** An identity flag `show` gives: `--as=bot`, `--profile work`, plain characters only. */
const PLAIN_IDENTITY = /^--?[A-Za-z][A-Za-z0-9_.-]{0,30}(?:[= ][A-Za-z0-9_.:@+-]{1,40})?$/;

/**
 * What a tool runs, for `show` (owner decision 2026-12-14): its program's base name and the plain words its
 * command starts with (its subcommand, before any option or placeholder), and the identity flags it acts
 * as: what a session needs to read the program's help (`help`) and write a tool `like` it. The loaded
 * tool's own, as installed on the owner's card and as trusted as its description, which sessions read
 * already; and only plain words (`HELP_WORD`), so no free text of a pack reaches a session this way. Never a
 * word FUSHI hides in a tool's definition (2026-12-14, ./definition.ts `hides`): the words stop before it.
 */
function runsLine(t: ToolSpec, secrets: readonly string[]): string {
  const base = programBase(t.command[0] ?? "");
  if (!PLAIN_PROGRAM.test(base) || hidesArg(base, undefined, secrets))
    return "runs a program whose name FUSHI doesn't show";
  const words: string[] = [];
  for (const [i, w] of t.command.slice(1).entries()) {
    if (
      words.length === PLAIN_WORDS_MAX ||
      !HELP_WORD.test(w) ||
      w.includes("..") ||
      hidesArg(w, t.command[i], secrets)
    )
      break;
    words.push(w);
  }
  const ids = identitiesOf(t.command).filter(
    (x) =>
      PLAIN_IDENTITY.test(x) &&
      !hidesArg(x, undefined, secrets) &&
      !x.split(" ").some((y, j, a) => hidesArg(y, a[j - 1], secrets)),
  );
  return `runs ${code([base, ...words].join(" "))}${ids.length > 0 ? `, acting as ${ids.map(code).join(" ")}` : ""}`;
}

/**
 * The values of `programs`' fixed environments a session never reads (owner decision 2026-12-19): each
 * classified `secret`, or not classified. A failed self-check's output hides them from the session.
 */
function hiddenEnvValues(programs: Readonly<Record<string, ProgramSpec>>): string[] {
  return Object.values(programs).flatMap((spec) => {
    const classes = envClasses(spec);
    return Object.entries(spec.env ?? {}).flatMap(([n, v]) => (classes[n] === "secret" ? [v] : []));
  });
}

/** One of the source's files as the pack editor reads it: its text hidden, or only its size. */
export interface EditorFile {
  path: string;
  bytes: number;
  text?: string;
}

/** The order the pack editor reads a pack's files in: pack.yaml, the tools.yaml files, policy.yaml, the rest. */
function editorRank(path: string): number {
  if (path === "pack.yaml") return 0;
  if (path === "tools.yaml" || /^skills\/[^/]+\/tools\.yaml$/.test(path)) return 1;
  if (path === "policy.yaml") return 2;
  if (path.startsWith("knowledge/")) return 4;
  return 3;
}

/** Whether a YAML file parses as one mapping, with no error (a duplicate key, say). */
function yamlParses(buf: Buffer | undefined): boolean {
  if (buf === undefined) return false;
  const doc = parseDocument(buf.toString("utf8"));
  return doc.errors.length === 0 && isMap(doc.contents);
}

/** Whether pack.yaml's environment value `name` of `program` is one no session reads, by its raw spec. */
function hiddenByClass(spec: unknown, name: string): boolean {
  const p = ProgramSpec.safeParse(spec);
  return !p.success || envClassOf(p.data, name) === "secret";
}

/** A source pack.yaml's environment values no session reads (`secret`, unclassified, or a program it can't read). */
function sourceHiddenEnv(packYaml: Buffer | undefined): string[] {
  let raw: unknown;
  try {
    raw = parse(packYaml?.toString("utf8") ?? "");
  } catch {
    return [];
  }
  const programs = (raw as { programs?: unknown } | null)?.programs;
  if (typeof programs !== "object" || programs === null) return [];
  return Object.values(programs as Record<string, unknown>).flatMap((spec) => {
    const env = (spec as { env?: unknown } | null)?.env;
    if (typeof env !== "object" || env === null) return [];
    return Object.entries(env as Record<string, unknown>).flatMap(([n, v]) =>
      typeof v === "string" && hiddenByClass(spec, n) ? [v] : [],
    );
  });
}

/**
 * pack.yaml's text with each environment value no session reads written `<hidden>` in place, whatever its
 * form (a block scalar too): the rest byte for byte. A pack.yaml that doesn't parse comes back as it is (the
 * caller's `hideText` still hides the values it knows).
 */
function hidePackYamlEnv(text: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return text;
  const programs = doc.get("programs", true);
  if (!isMap(programs)) return text;
  const spans: Array<[number, number]> = [];
  for (const pair of programs.items) {
    const spec = pair.value;
    if (!isMap(spec)) continue;
    const env = spec.get("env", true);
    if (!isMap(env)) continue;
    const raw = spec.toJSON();
    for (const e of env.items) {
      const name = isScalar(e.key) ? String(e.key.value) : undefined;
      if (name === undefined || !isScalar(e.value) || !e.value.range) continue;
      if (hiddenByClass(raw, name)) spans.push([e.value.range[0], e.value.range[1]]);
    }
  }
  let out = text;
  for (const [a, b] of spans.sort((x, y) => y[0] - x[0])) out = `${out.slice(0, a)}${HIDDEN}${out.slice(b)}`;
  return out;
}

/** A sample call of a version's tool, built as fushid would run it (`buildCall`, never run), for the editor. */
function sampleLine(
  tools: readonly ToolSpec[],
  x: { tool: string; args: Record<string, unknown> },
  now: Date,
  hidden: readonly string[],
): string {
  const t = tools.find((y) => y.name === x.tool);
  if (!t) return `- ${x.tool}: the pack has no such tool with this change`;
  const b = buildCall(t, x.args, { repos: { repos: [] }, now });
  if (!b.ok) return `- ${x.tool}: refused: ${hideText(b.reason, hidden)}`;
  return `- ${x.tool} ${hideText(JSON.stringify(x.args), hidden)} runs ${hideText(JSON.stringify(b.argv), hidden)}`;
}

/** A value from a pack inline on the card, as code: no backtick of its own can end it. */
function code(v: string): string {
  return `\`${v.replace(/`/g, "'")}\``;
}

/** Lines inside a code block: no fence of their own can end it. */
function fenced(lines: readonly string[]): string[] {
  return lines.map((l) => l.replace(/```/g, "'''"));
}

/** A list item, wrapped whole: its continuation lines indented under it. */
function item(line: string): string[] {
  return wrap(line, PACK_LINE_MAX - 2).map((l, i) => (i === 0 ? l : `  ${l}`));
}

/** A folder name under `dir` not yet taken: `<base>`, else `<base>-1`, `<base>-2`… */
function uniqueIn(dir: string, base: string): string {
  let name = join(dir, base);
  for (let i = 1; existsSync(name); i++) name = join(dir, `${base}-${i}`);
  return name;
}

/** Writes a pack's files under `dir` (created), with their modes. */
function writeTree(
  dir: string,
  files: ReadonlyMap<string, Buffer>,
  modes: ReadonlyMap<string, number>,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [rel, buf] of files) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    writeFileSync(abs, buf, { flag: "wx", mode: 0o600 });
    chmodSync(abs, (modes.get(rel) ?? 0o644) | 0o600);
  }
}

/**
 * Takes the write bits from every folder and file under `dir` (`writable` false), or gives the folders theirs
 * back (true), so the folder can be removed: a self-check's copy of a version is read-only.
 */
function writeBits(dir: string, writable: boolean): void {
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const at = join(d, e.name);
      if (e.isDirectory()) {
        if (writable) chmodSync(at, 0o700);
        walk(at);
        if (!writable) chmodSync(at, 0o500);
      } else if (e.isFile() && !writable) chmodSync(at, lstatSync(at).mode & 0o555);
    }
  };
  try {
    if (writable) chmodSync(dir, 0o700);
    walk(dir);
    if (!writable) chmodSync(dir, 0o500);
  } catch {}
}

/**
 * Keeps the newest few old versions in a pack's backups folder, the newest few rejected ones, and the newest
 * few copies of a change's source files from a git checkout (`source-<time>`); never a folder in `protect`
 * (the ones the change record names).
 */
function pruneBackups(keep: string, protect: readonly string[]): void {
  try {
    const names = readdirSync(keep);
    const kept = new Set(protect.map((x) => resolve(x)));
    for (const re of [
      /^\d{8}T\d{6}Z(?:-\d+)?$/,
      /^rejected-\d{8}T\d{6}Z(?:-\d+)?$/,
      /^source-\d{8}T\d{6}Z(?:-\d+)?$/,
    ]) {
      const old = names
        .filter((n) => re.test(n))
        .sort()
        .reverse()
        .slice(KEEP_PACK_BACKUPS);
      for (const n of old)
        if (!kept.has(resolve(keep, n))) rmSync(join(keep, n), { recursive: true, force: true });
    }
  } catch {}
}
