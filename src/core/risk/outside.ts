// Outside-content mark (T7 sessions, safeguards §4): records that a session has read content FUSHI can't
// vouch for. Untrusted is the default (safeguards §4, taint completeness): only the owner's own typed
// messages, FUSHI's fixed text, registered repos' tracked files at a commit, pack docs, the packs' code,
// docs and aggregate tools, the owner's trusted folders and known-local commands on trusted paths keep a
// session clean. A Bash call or a file read is clean only when the trust check (./trust.ts, run by the
// session manager) vouched for it (`trusted`); fushid's own tools are judged by `FUSHI_RESULTS`; any other
// tool is outside content. The mark only goes up. Pure.
import { parseShell } from "./shell.ts";

export type ContentSource =
  /** A chat message the session receives. */
  | { kind: "message"; senderIsOwner: boolean }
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

export interface OutsideRules {
  /**
   * Manifest tools by the name the session calls them, with their data class; `passthrough`: a passthrough
   * tool (its output always marks, whatever its class).
   */
  manifestTools?: ReadonlyMap<
    string,
    { dataClass: "aggregate" | "user-level" | "code" | "docs"; passthrough?: boolean }
  >;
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
 *   - `self`: the tool marks the session itself by what it returns, before it returns (`recall` and
 *     `person_info` by the marks the facts and notes carry; `chat_history`, `view_image` by each message's
 *     sender and FUSHI's lines by their author session; the topic tools by titles and entries;
 *     `forget`, `undo`, `tidy` by the facts they show);
 *   - `outside`: what another system answered: the code host's (`push_branch`, `draft_mr`,
 *     `workspace_fetch`), an install's output (`workspace_request`), a describing model's (`sticker_update`),
 *     the quarantined researcher's summary of web pages (`research`).
 */
export const FUSHI_RESULTS: Readonly<Record<string, "local" | "self" | "outside">> = {
  reply: "local",
  post_to_group: "local",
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
  draft_mr: "outside",
  push_branch: "outside",
  request_setup: "local",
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
    // Code, curated docs and aggregates are not outside content; user-level data (raw log lines, a user's
    // records) and a passthrough tool's output (a CLI's free-form answer) are.
    return manifest.passthrough !== true && CLEAN_DATA_CLASSES.has(manifest.dataClass)
      ? { outside: false }
      : { outside: true, source: `${manifest.dataClass} data from ${tool}` };
  }
  if (tool === "Bash") {
    if (trusted) return { outside: false };
    return { outside: true, source: why ?? bashSource(input, rules) };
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
 * The owner's private content a source puts in the session (safeguards §5), named for the research card's
 * header, or undefined: the result of a pack's manifest tool of data class `docs` (internal docs, such as an
 * internal wiki reader), or of a class it doesn't know (fail closed). `code` and `aggregate` don't count
 * (owner decision: code-then-web and metrics-then-web research are everyday flows), and `user-level` marks
 * the session anyway. Not outside content for that (`CLEAN_DATA_CLASSES`): the session stays as clean as it
 * was, but its own web questions go on the research card, since one could carry internal text into a public
 * query. Pure.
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
    case "code":
    case "aggregate":
    case "user-level":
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

export interface SessionIntegrity {
  outside: boolean;
  /** The first few sources, oldest first. */
  sources: readonly string[];
}

export const CLEAN: SessionIntegrity = { outside: false, sources: [] };
const MAX_SOURCES = 10;

/** Returns the session's integrity after it reads `source`. Never goes back down. */
export function markOutside(
  state: SessionIntegrity,
  source: ContentSource,
  rules?: OutsideRules,
): SessionIntegrity {
  const mark = outsideSource(source, rules);
  if (!mark.outside || mark.source === undefined) return state;
  if (state.sources.includes(mark.source) || state.sources.length >= MAX_SOURCES) {
    return state.outside ? state : { ...state, outside: true };
  }
  return { outside: true, sources: [...state.sources, mark.source] };
}
