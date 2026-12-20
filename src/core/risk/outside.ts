// Outside-content mark (T7 sessions, safeguards §4): records that a session has read content FUSHI can't
// vouch for. Untrusted is the default (safeguards §4, taint completeness): only the owner's own typed
// messages, FUSHI's fixed text, registered repos' tracked files at a commit, pack docs, the packs' code,
// docs and aggregate tools, the owner's trusted folders and known-local commands on trusted paths keep a
// session clean. A Bash call or a file read is clean only when the trust check (./trust.ts, run by the
// session manager) vouched for it (`trusted`); fushid's own tools are judged by `FUSHI_RESULTS`; any other
// tool is outside content. The mark only goes up, except by the owner's Trust this (owner decision
// 2026-12-12): when the only things that marked an owner session are images or files the owner uploaded in
// the conversation, the owner may vouch for them, and the session goes back to clean. So the mark keeps,
// beside its sources' words, what kind of thing set it (`MarkKinds`). Pure.
import { parseShell } from "./shell.ts";

/** The source an image or file the owner sent marks a session with (`ownerContentMark`, `view_image`). */
export const OWNER_UPLOAD = "an image or file the owner sent";

const INHERITED = "an earlier session of this conversation read outside content (";

/**
 * An earlier session's mark a new session of the same conversation starts with (`episodeInherited`), named by
 * its first source; one that is itself inherited isn't wrapped again.
 */
export function inheritedSource(first: string): string {
  return first.startsWith(INHERITED) ? first : `${INHERITED}${first})`;
}

/**
 * An image or file the owner uploaded in their DM (owner decision 2026-12-12): FUSHI's own reference to it,
 * the message that carried it, when fushid took it and whether it was an image, never its name, caption or
 * bytes. Plain JSON (the session's row and a Trust this card keep it).
 */
export interface OwnerUpload {
  messageId: string;
  /** When the message reached FUSHI (ISO 8601). */
  at: string;
  what: "image" | "file";
}

export type ContentSource =
  /** A chat message the session receives. */
  | { kind: "message"; senderIsOwner: boolean }
  /**
   * An image or file the owner uploaded in their DM: their own message's attachment, never a forward, a
   * quote, a history read or another person's. It marks like any outside content; it is the one source the
   * owner may vouch for (Trust this, owner decision 2026-12-12).
   */
  | { kind: "upload"; upload: OwnerUpload }
  /** An alert or ticket delivered to the session (for example an alert card in an oncall group). */
  | { kind: "alert" }
  /** A topic entry read into the session; `writtenIn` is the chat kind its author session served. */
  | { kind: "topic"; writtenIn: "owner" | "group" }
  /** The owner-approved brief that starts a coding session: vetted, so not outside content. */
  | { kind: "brief" }
  /**
   * A tool result the session reads. `trusted`: the trust check (./trust.ts) vouched for this Bash call or
   * file read; `why`: what it found instead (the source named). Neither: a Bash call or a file read is
   * outside content.
   */
  | { kind: "tool"; tool: string; input?: unknown; trusted?: true; why?: string }
  /**
   * Text a marked session handed on (safeguards §2.6: a job seeded by it), with why it is marked: the reader
   * is marked too.
   */
  | { kind: "carried"; source: string };

/**
 * The owner's override of a manifest tool's taint (`sessions.taint`, src/core/packs/taint.ts `toolTaint`),
 * resolved for one session: `mark`, its result marks whatever its class; `clean`, it keeps the session clean
 * (an owner session's non-passthrough tool at its pinned hash only). It never changes the tool's data class.
 */
export interface TaintOverride {
  mode: "mark" | "clean";
  /** The pack the tool came from, and its manifest hash as loaded (for the audit row). */
  pack: string;
  hash: string;
}

/** A manifest tool as the mark judges it. */
export interface ManifestToolRule {
  dataClass: "aggregate" | "user-level" | "code" | "docs";
  /** A passthrough tool: its output always marks, whatever its class (and a `clean` override never applies). */
  passthrough?: boolean;
  /** The pack it came from (`LoadedPack.name`), when known. */
  pack?: string;
  /** The owner's override for this session, if any. */
  taint?: TaintOverride;
}

/**
 * A manifest tool as it ran, captured from the pack load whose spec ran it (`follow_up`'s check, a condition
 * follow-up's): its output that reaches a session later is judged by this, never by the session's own
 * entry for the name, which a pack reload may have left behind. Plain JSON (a queued turn carries it).
 */
export interface RanTool {
  tool: string;
  dataClass: ManifestToolRule["dataClass"];
  passthrough?: true;
  /** The pack it came from, when known. */
  pack?: string;
  /** Its manifest hash as loaded (src/core/manifests/hash.ts). */
  hash: string;
}

export interface OutsideRules {
  /** Manifest tools by the name the session calls them. */
  manifestTools?: ReadonlyMap<string, ManifestToolRule>;
  /** Programs whose output is outside content when an owner session runs them (log or chat CLIs from a pack). */
  outsideCommands?: ReadonlySet<string>;
  /**
   * fushid's own tools, by the name the session calls them (`mcp__fushi__reply`, …): each is judged by
   * `FUSHI_RESULTS`, by its short name; one the table doesn't list is outside content.
   */
  fushiTools?: ReadonlySet<string>;
}

export interface OutsideMark {
  outside: boolean;
  /** Why, for the audit log and `sessions.show`. */
  source?: string;
}

/**
 * Built-in tools whose results hold nothing from outside the session: the model's own notes (the task
 * tools), the reviewed skills and tool listings (`Skill`, `ToolSearch`), a write's acknowledgement. An
 * `Agent` call is judged by its subagent's own tool calls (their hooks carry `agent_id`), not as one result.
 */
const LOCAL_TOOLS = new Set([
  "Write",
  "TodoWrite",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "Skill",
  "ToolSearch",
  "Agent",
  "ExitPlanMode",
  // Names only (owner decision 2026-11-20): listing doesn't mark, like `ls`.
  "Glob",
]);
/** Built-in tools that read files: clean only when the trust check vouched for every path they read. */
export const FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Grep",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);
/**
 * Built-in tools that read a background Bash command's output (owner chose B, 2026-12-21): clean only when
 * the trust check vouched for the originating background Bash command, judged like foreground.
 */
export const BASH_OUTPUT_TOOLS: ReadonlySet<string> = new Set(["BashOutput", "TaskOutput"]);
/**
 * Manifest data classes whose results aren't outside content (safeguards §4): code, curated docs, and
 * aggregate data (owner decision 2026-11-20: numbers and service-defined labels from owner-reviewed pack
 * tools). `user-level` marks, and so does any class this set doesn't name.
 */
const CLEAN_DATA_CLASSES: ReadonlySet<string> = new Set(["code", "docs", "aggregate"]);
/** Tools whose results are always outside content: they mark before they run (safeguards §4 timing). */
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);
const WEB_COMMANDS = new Set(["curl", "wget", "http", "https", "xh", "lynx", "w3m"]);

/**
 * How each of fushid's own tools' results counts (safeguards §4, by the tool's short name):
 *   - `local`: fushid's fixed text (`send_image`'s "sent"), the session's own words read back, or pack docs (`knowledge_*`, decision:
 *     docs bundled with a pack are trusted); an approval's ID; FUSHI's own state (`workspace`, whose one
 *     line from outside, a failed fetch's error, marks it in the tool itself);
 *   - `self`: the tool marks the session itself by what it returns, before it returns (`groups_list` by the
 *     group names it shows; `push_branch`, `draft_mr` and `update_mr` by the code host's or git's own words
 *     in a failure: their other answers are fushid's words, with paths, a commit and a URL it checked (clean
 *     writers step 4, src/core/sessions/manager-live.ts `publishAnswer`); `recall` and
 *     `person_info` by the marks the facts and notes carry; `chat_history`, `view_image` by each message's
 *     sender and FUSHI's lines by their author session; the topic tools by titles and entries;
 *     `forget`, `undo`, `tidy` by the facts they show);
 *   - `outside`: what another system answered: a fetch's (`workspace_fetch`), an install's output (`workspace_request`), a describing model's (`sticker_update`),
 *     the quarantined researcher's summary of web pages (`research`).
 */
export const FUSHI_RESULTS: Readonly<Record<string, "local" | "self" | "outside">> = {
  reply: "local",
  post_to_group: "local",
  // The groups FUSHI is in (owner decision 2026-12-14): its own records. An allowed group's name and short
  // name are its members' words (owner decision 2026-12-15): the tool marks the session when it shows one
  // (src/core/sessions/groups.ts); the rest is IDs and statuses.
  groups_list: "self",
  remember: "self",
  recall: "self",
  person_info: "self",
  who_is: "self",
  forget: "self",
  undo: "self",
  tidy: "self",
  sticker_update: "outside",
  session_note: "local",
  chat_history: "self",
  view_image: "self",
  // Safeguards §2.8: fushid's own line ("sent", the message ID, the size it was scaled to) or why not.
  send_image: "local",
  misrouted: "local",
  ask_owner: "local",
  brief: "local",
  // Clean writers step 4: the code host's and git's own words mark (`publishAnswer`); fushid's don't.
  draft_mr: "self",
  update_mr: "self",
  push_branch: "self",
  request_setup: "local",
  // Owner decision 2026-12-20: fushid executes checks, commits and read-only git inspection itself.
  // `commit` and `repo_status` check every changed/diffed file against `pathTrust` + clean writes/commits
  // and mark the session themselves (`self`) when unvouched content is staged or surfaced (S1/N3).
  run_checks: "local",
  commit: "self",
  repo_status: "self",
  topic_read: "self",
  topic_add: "local",
  suggest_topic: "local",
  suggest_topic_link: "local",
  topics_list: "self",
  topic_link: "self",
  topic_unlink: "local",
  topic_relate: "local",
  workspace_request: "outside",
  workspace: "self",
  workspace_fetch: "outside",
  // FUSHI's own state: the lock, the pins, and skills' descriptions from the pinned snapshots, the loaded
  // packs and the registered repos, the same text their sessions load as instructions.
  skills_list: "local",
  skills_request: "local",
  // FUSHI's own config.yaml and repos.yaml, the owner's files; a pack source's check in fushid's own words.
  config_request: "local",
  // The installed packs, their install records' checked fields and the registered sources' checks, in
  // fushid's own words with only names, versions and the folders config.yaml names: no text from a pack's
  // folder (src/core/packs/source-dir.ts `SourceCheck`).
  pack_request: "local",
  job_draft: "local",
  follow_up: "local",
  follow_up_cancel: "local",
  job_result: "local",
  knowledge_search: "local",
  knowledge_read: "local",
  service_lookup: "local",
  // Safeguards §5: the quarantined researcher's summary of web pages.
  research: "outside",
};

/** The prefix of fushid's MCP server's tools. */
const FUSHI_PREFIX = "mcp__fushi__";

/** Whether reading this source makes the session's content outside content. */
export function outsideSource(source: ContentSource, rules: OutsideRules = {}): OutsideMark {
  switch (source.kind) {
    case "message":
      return source.senderIsOwner
        ? { outside: false }
        : { outside: true, source: "message from someone other than the owner" };
    case "alert":
      return { outside: true, source: "alert" };
    case "topic":
      return source.writtenIn === "group"
        ? { outside: true, source: "linked topic entry from a group" }
        : { outside: false };
    case "upload":
      return { outside: true, source: OWNER_UPLOAD };
    case "brief":
      return { outside: false };
    case "tool":
      return toolSource(source.tool, source.input, rules, source.trusted === true, source.why);
    case "carried":
      return { outside: true, source: source.source };
  }
}

function toolSource(
  tool: string,
  input: unknown,
  rules: OutsideRules,
  trusted: boolean,
  why: string | undefined,
): OutsideMark {
  if (WEB_TOOLS.has(tool)) return { outside: true, source: `web page (${tool})` };
  const manifest = rules.manifestTools?.get(tool);
  if (manifest) {
    // The owner's override first (safeguards §4, `sessions.taint`): `mark` marks whatever the class;
    // `clean` keeps the session clean, never for a passthrough tool.
    if (manifest.taint?.mode === "mark")
      return { outside: true, source: `${manifest.dataClass} data from ${tool} (sessions.taint: mark)` };
    if (manifest.taint?.mode === "clean" && manifest.passthrough !== true) return { outside: false };
    return classMarks(manifest)
      ? { outside: true, source: `${manifest.dataClass} data from ${tool}` }
      : { outside: false };
  }
  if (tool === "Bash") {
    if (trusted) return { outside: false };
    return { outside: true, source: why ?? bashSource(input, rules) };
  }
  if (BASH_OUTPUT_TOOLS.has(tool)) {
    if (trusted) return { outside: false };
    return { outside: true, source: why ?? `output of an unknown background task (${tool})` };
  }
  if (FILE_READ_TOOLS.has(tool)) {
    if (trusted) return { outside: false };
    return { outside: true, source: why ?? `a file outside the trusted places (${tool})` };
  }
  if (LOCAL_TOOLS.has(tool)) return { outside: false };
  if (rules.fushiTools?.has(tool) && tool.startsWith(FUSHI_PREFIX)) {
    const kind = FUSHI_RESULTS[tool.slice(FUSHI_PREFIX.length)];
    if (kind === "local" || kind === "self") return { outside: false };
    if (kind === "outside") return { outside: true, source: `result of ${tool.slice(FUSHI_PREFIX.length)}` };
  }
  // An unknown tool (an MCP server, a new built-in) may carry anything: count it, to be safe.
  return { outside: true, source: `result of ${tool}` };
}

/**
 * Whether a manifest tool's result marks by its spec alone: user-level data (raw log lines, a user's
 * records) and a passthrough tool's output (a CLI's free-form answer) do; code, curated docs and aggregates
 * don't.
 */
function classMarks(m: ManifestToolRule): boolean {
  return m.passthrough === true || !CLEAN_DATA_CLASSES.has(m.dataClass);
}

/**
 * The override that kept this read clean (safeguards §4, `sessions.taint`), for its audit row: a `clean`
 * override on a tool whose spec alone marks. Undefined otherwise. Pure.
 */
export function trustedByConfig(
  source: ContentSource,
  rules: OutsideRules = {},
): (TaintOverride & { tool: string; dataClass: ManifestToolRule["dataClass"] }) | undefined {
  if (source.kind !== "tool") return undefined;
  const m = rules.manifestTools?.get(source.tool);
  if (m?.taint?.mode !== "clean" || m.passthrough === true || !classMarks(m)) return undefined;
  const tool = source.tool.startsWith(FUSHI_PREFIX) ? source.tool.slice(FUSHI_PREFIX.length) : source.tool;
  return { ...m.taint, tool, dataClass: m.dataClass };
}

/**
 * The owner's private content a source puts in the session (safeguards §5), named for the research card's
 * header, or undefined: the result of a pack's manifest tool of data class `docs` (internal docs, such as an
 * internal wiki reader), or of a class it doesn't know (fail closed). `code` and `aggregate` don't count
 * (owner decision: code-then-web and metrics-then-web research are everyday flows), and `user-level` marks
 * the session anyway, unless the owner's `clean` override kept it clean (`sessions.taint`): then it counts
 * here, as user-level data. Not outside content for that (`CLEAN_DATA_CLASSES`): the session stays as clean
 * as it was, but its own web questions go on the research card, since one could carry internal text into a
 * public query. Pure.
 */
export function privateSource(source: ContentSource, rules: OutsideRules = {}): string | undefined {
  if (source.kind !== "tool") return undefined;
  const manifest = rules.manifestTools?.get(source.tool);
  if (!manifest) return undefined;
  const name = source.tool.startsWith(FUSHI_PREFIX) ? source.tool.slice(FUSHI_PREFIX.length) : source.tool;
  const c = manifest.dataClass;
  switch (c) {
    case "docs":
      return `internal docs (${name})`;
    case "user-level":
      // Kept clean by the owner's override, it is still private data (safeguards §5).
      return manifest.taint?.mode === "clean" && manifest.passthrough !== true
        ? `user-level data (${name})`
        : undefined;
    case "code":
    case "aggregate":
      return undefined;
    default: {
      const _unknown: never = c;
      return `internal docs (${name})`;
    }
  }
}

/** The source a Bash call that the trust check didn't vouch for is named by: its web or pack command. */
function bashSource(input: unknown, rules: OutsideRules): string {
  const command =
    typeof input === "object" && input !== null ? (input as { command?: unknown }).command : undefined;
  if (typeof command !== "string" || command.trim() === "") return "a Bash call with no command";
  const parsed = parseShell(command, {});
  let first: string | undefined;
  for (const text of [command, ...parsed.substitutions]) {
    for (const cmd of parseShell(text, {}).commands) {
      const prog =
        cmd.words
          .find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text))
          ?.text.split("/")
          .pop() ?? "";
      if (WEB_COMMANDS.has(prog)) return `web content (${prog})`;
      if (rules.outsideCommands?.has(prog)) return `output of ${prog}`;
      first ??= prog || undefined;
    }
  }
  return `output of ${first?.slice(0, 40) ?? "a command"}`;
}

/**
 * What marked a session, by kind, beside the sources' words (owner decision 2026-12-12, Trust this): the
 * images and files the owner uploaded in the conversation, and whether anything else marked it. `other`
 * never goes back down, and every source but an upload sets it: an unknown one too (fail closed).
 */
export interface MarkKinds {
  uploads: readonly OwnerUpload[];
  other: boolean;
}

export interface SessionIntegrity {
  outside: boolean;
  /** The first few sources, oldest first. */
  sources: readonly string[];
  /**
   * What marked it, by kind. Undefined: not known (a row from before this was kept), which counts as
   * something other than the owner's uploads.
   */
  kinds?: MarkKinds;
}

export const NO_KINDS: MarkKinds = { uploads: [], other: false };
export const CLEAN: SessionIntegrity = { outside: false, sources: [], kinds: NO_KINDS };
const MAX_SOURCES = 10;
/** The most uploads a mark keeps by kind; one more counts as something else (fail closed). */
export const MAX_UPLOADS = 20;

/** Returns the session's integrity after it reads `source`. Never goes back down. */
export function markOutside(
  state: SessionIntegrity,
  source: ContentSource,
  rules?: OutsideRules,
): SessionIntegrity {
  const mark = outsideSource(source, rules);
  if (!mark.outside || mark.source === undefined) return state;
  const kinds = nextKinds(state.kinds, source);
  const sources =
    state.sources.includes(mark.source) || state.sources.length >= MAX_SOURCES
      ? state.sources
      : [...state.sources, mark.source];
  if (state.outside && sources === state.sources && kinds === state.kinds) return state;
  return { outside: true, sources, ...(kinds ? { kinds } : {}) };
}

/** The kinds after a source that marks: an upload added (once per message), anything else `other`. */
function nextKinds(k: MarkKinds | undefined, source: ContentSource): MarkKinds | undefined {
  if (!k) return undefined;
  if (source.kind !== "upload") return k.other ? k : { uploads: k.uploads, other: true };
  if (k.uploads.some((u) => u.messageId === source.upload.messageId)) return k;
  if (k.uploads.length >= MAX_UPLOADS) return k.other ? k : { uploads: k.uploads, other: true };
  return { uploads: [...k.uploads, { ...source.upload }], other: k.other };
}

/** The words a mark set only by the owner's uploads may carry: the upload's, or an earlier session's for one. */
const UPLOAD_SOURCES: ReadonlySet<string> = new Set([OWNER_UPLOAD, inheritedSource(OWNER_UPLOAD)]);

/**
 * The owner's uploads a Trust this would vouch for (owner decision 2026-12-12): the session is marked, and
 * every reason it is, by kind and by the sources' words, is an image or file the owner uploaded in the
 * conversation. Undefined otherwise: anything else marked it, or what marked it isn't known. Pure.
 */
export function trustable(state: SessionIntegrity): readonly OwnerUpload[] | undefined {
  const k = state.kinds;
  if (!state.outside || !k || k.other || k.uploads.length === 0) return undefined;
  if (state.sources.length === 0 || !state.sources.every((s) => UPLOAD_SOURCES.has(s))) return undefined;
  return k.uploads;
}
