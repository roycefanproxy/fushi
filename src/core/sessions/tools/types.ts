// The types of fushid's chat tools (../tools.ts): what a session's tools are wired to (`FushiToolsOptions`,
// the manager binds them to the session and its turn) and the server they make.
import type { AskOwnerInput, AskResult } from "../../approvals/desk.ts";
import type { ToolResult } from "../../manifests/run.ts";
import type { ToolSpec } from "../../manifests/schema.ts";
import type { SessionProfile } from "../../registry/index.ts";
import type { PostRequest } from "../../replychecks/fields.ts";
import type { ReplyOutcome, ReplyRequest } from "../../replychecks/path.ts";
import type { ManifestToolRule, TaintOverride } from "../../risk/outside.ts";
import type { ToolDef } from "../../runtime/port.ts";
import type { StickerUndoResult, StickerUpdateInput, StickerUpdateResult } from "../../stickers/update.ts";
import type {
  ForgetResult,
  RememberInput,
  RememberResult,
  StoredFact,
  TidyChange,
  TidyResult,
  UndoResult,
} from "../memory.ts";

export interface FushiToolsOptions {
  profile: SessionProfile;
  /**
   * A tool threw (it didn't expect what happened): the error for fushid's log and the audit. The session
   * gets `TOOL_FAILED`, fixed words, never the error's message, which can quote outside text.
   */
  toolFailed?(tool: string, err: unknown): void;
  reply(args: ReplyRequest): Promise<ReplyOutcome>;
  /** `post_to_group` (owner sessions): the DM→group post on the owner's instruction. */
  post?(args: PostRequest): Promise<ReplyOutcome>;
  /**
   * Every `post_to_group` goes to the owner on a card first (the owner's `sessions.ownerDm.whenMarked: keep`,
   * owner decision 2026-12-14): the tool's description says so.
   */
  postOnCard?: boolean;
  /** `groups_list` (owner sessions): the groups FUSHI is in, from its own records (owner decision 2026-12-14). */
  groupsList?(): string;
  remember?(args: RememberInput): RememberResult;
  /**
   * `remember` with a `person` target (owner sessions, T18): that person's record in the people notes, on
   * the owner's own instruction only (people/index.ts checks the turn).
   */
  rememberPerson?(args: {
    person: string;
    role?: string;
    team?: string;
    text?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; reason: string; candidates?: string[] }>;
  recall?(query: string | undefined): StoredFact[];
  /** `person_info` (owner sessions): the people notes, everything. */
  personInfo?(query: string | undefined): string;
  /** `who_is` (group sessions): name, role and team of the group's own members only; never notes. */
  whoIs?(name: string): Promise<string>;
  /**
   * `knowledge_search` and `knowledge_read` (T14, owner and group sessions): the curated docs this session
   * may see, filtered by fushid (a group sees group-safe docs and restricted ones for its chat). Without
   * them the tools aren't offered.
   */
  knowledgeSearch?(args: {
    query?: string;
    limit?: number;
  }): { text: string; isError: boolean } | Promise<{ text: string; isError: boolean }>;
  knowledgeRead?(args: {
    doc?: string;
    startLine?: number;
    endLine?: number;
  }): { text: string; isError: boolean } | Promise<{ text: string; isError: boolean }>;
  /**
   * `service_lookup` (knowledge.md §2.8, owner and group sessions): where a service is (`repo:folder`) and
   * its docs, from the registered repos' service indexes; names and paths only. Offered when an index has
   * names.
   */
  serviceLookup?(args: { name?: string }): Promise<{ text: string; isError: boolean }>;
  /** Owner sessions: `forget`, `undo` and `tidy`, checked against the running turn by persona memory. */
  forget?(which: string | undefined): ForgetResult;
  undo?(changeId: string | undefined): UndoResult;
  tidy?(changes: TidyChange[] | undefined): TidyResult;
  /**
   * `sticker_update` (owner sessions): a change to a sticker of this chat on the owner's own instruction
   * (stickers/update.ts checks the turn and the ref); `undo` with a sticker change id reverts one.
   */
  stickerUpdate?(args: StickerUpdateInput): Promise<StickerUpdateResult>;
  stickerUndo?(change: string | undefined): StickerUndoResult;
  /**
   * Group sessions (T10): `ask_owner`, a request beyond the group profile, and `brief`, a coding brief;
   * each becomes an approval card in the owner's DM (the session isn't paused). A `brief` is a suggestion
   * (clean writers step 3): FUSHI's brief writer writes the brief from the owner's own words in the turn (the
   * call waits for it), or the owner gets the suggestion on a card when the turn has none.
   */
  askOwner?(args: AskOwnerInput): AskResult;
  brief?(args: unknown): AskResult | Promise<AskResult>;
  /**
   * `draft_mr` (coding sessions, T12): fushid fills the repo, the session's own branch and the target, runs
   * the code-host pack's `change_open_draft` tool (a draft unless `draft` is false, owner decision
   * 2026-12-19), and records the MR only when its answer says the draft state asked for.
   */
  draftMr?(args: {
    title: string;
    description: string;
    draft?: boolean;
    /** The branch's commit the owner's card was made at (clean writers step 4); fushid's, when a card pinned it. */
    tip?: string;
  }): Promise<{ ok: boolean; text: string }>;
  /**
   * `update_mr` (coding sessions): fushid fills the repo and the MR recorded for the session's own worktree,
   * runs the code-host pack's `change_update` tool with the fields given (title, description, draft), and
   * records the draft state the answer says.
   */
  updateMr?(args: {
    title?: string;
    description?: string;
    draft?: boolean;
    /** The branch's commit the owner's card was made at (clean writers step 4); fushid's, when a card pinned it. */
    tip?: string;
  }): Promise<{ ok: boolean; text: string }>;
  /**
   * `push_branch` (clone-layout coding sessions): fushid pushes the session's own branch from its tree to the
   * code host, outside the sandbox; no force, no other branch; only within its brief's scope (clean writers
   * step 3). `tip` is the commit a card pinned, when the push needs one (safeguards §2.3, a sensitive file, a
   * widening); `widen` and `why` ask the owner to widen the scope, on that card.
   */
  pushBranch?(args: {
    tip?: string | undefined;
    widen?: string[] | undefined;
    why?: string | undefined;
  }): Promise<{ ok: boolean; text: string }>;
  /**
   * `request_setup` (clone-layout coding sessions): asks the owner to run the repo's setup again, on a card
   * bound to the dependency files the session changed; never runs anything by itself.
   */
  requestSetup?(): Promise<{ ok: boolean; text: string }>;
  /**
   * `run_checks` (clone-layout coding sessions, owner decision 2026-12-20): runs a named check from
   * repos.yaml `checks` directly (no shell) inside the coding sandbox with a clean environment.
   */
  runChecks?(args: { name: string; path?: string | undefined }): Promise<{ ok: boolean; text: string }>;
  /**
   * `commit` (clone-layout coding sessions, owner decision 2026-12-20): checks tree git integrity, stages all
   * changes or the validated paths, and commits with locked git env/flags and `-F`.
   */
  commit?(args: { message: string; paths?: string[] | undefined }): Promise<{ ok: boolean; text: string }>;
  /**
   * `repo_status` (clone-layout coding sessions, owner decision 2026-12-20): read-only `status`, `diff` or
   * `log` run by fushid with locked git env/flags (`--no-ext-diff`, `--no-textconv`, never `--no-index`).
   */
  repoStatus?(args: {
    mode: "status" | "diff" | "log";
    against?: "head" | "staged" | "base" | undefined;
    stat?: boolean | undefined;
    limit?: number | undefined;
    path?: string | undefined;
  }): Promise<{ ok: boolean; text: string }>;
  /**
   * `session_note`: the session card's facts; `now` (not in groups) is the session's status line on its
   * progress card, checked first: a blocked `now` refuses the whole call with the reason.
   */
  sessionNote(args: {
    task?: string;
    deployedCommit?: string;
    label?: string;
    now?: string;
  }): { ok: true; note?: string } | { ok: false; reason: string };
  /**
   * `chat_history` (owner and group sessions): earlier messages of the session's own chat, as the text the
   * tool returns, or why not (a `post_only` chat, the per-turn cap, no history read).
   */
  chatHistory?(args: {
    before?: string;
    around?: string;
    limit?: number;
  }): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * `view_image` (owner and group sessions): one image of the session's own chat by its reference, as
   * base64, or why not (another chat's, a `post_only` chat, the per-turn cap, a failed read).
   */
  viewImage?(args: {
    ref: string;
  }): Promise<{ ok: true; mediaType: string; data: string; note: string } | { ok: false; reason: string }>;
  /**
   * `send_image` (owner sessions, safeguards §2.8): a PNG, JPEG or SVG from the session's scratch folder, or
   * SVG text given inline, into this conversation (the owner's DM), read (an SVG checked and rendered) and
   * re-encoded by fushid. Only where the chat adapter has the
   * `images` facet and the system can re-encode: without it the tool isn't offered.
   */
  sendImage?(args: {
    path?: string | undefined;
    svg?: string | undefined;
  }): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  misrouted(reason: string): string;
  /**
   * `research` (owner and group sessions, safeguards §5): a question for the quarantined researcher, read
   * from people's messages in this chat by their IDs, or (an owner session) written by the session: run at
   * once while it is clean, on the owner's card once it is marked. The checked summary and its sources as
   * data, the card's note, or why not.
   */
  research?(args: {
    messages?: string[] | undefined;
    question?: string | undefined;
    questions?: string[] | undefined;
  }): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * Topics (T11): read and add to this conversation's topic; suggest one (a card for the owner); in owner
   * sessions list, link, unlink and relate on the owner's own words only. None creates or links by itself.
   */
  topics?: SessionTopicTools;
  /**
   * T13: `job_draft` (a job for the owner's tap), `follow_up` and `follow_up_cancel` (this session's
   * one-off follow-ups), and in a job run's session only `job_result` (the run's state record).
   */
  jobDraft?(args: unknown): SchedulingResult | Promise<SchedulingResult>;
  followUp?(args: unknown): SchedulingResult | Promise<SchedulingResult>;
  followUpCancel?(args: { id: string }): SchedulingResult;
  jobResult?(args: { state: unknown }): SchedulingResult;
  /** A job run's session: its profile's tools less `JOB_RUN_EXCLUDED`, plus `job_result`. */
  jobRun?: boolean;
  /**
   * Owner sessions: `workspace_request`, an action fushid takes for the session outside its sandbox, on the
   * owner's own message and the owner's tap (the guard holds the call; ./install.ts).
   */
  workspaceRequest?(
    args: Record<string, unknown> & { action: string; command?: string | undefined },
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /** `workspace` (2026-11-18): the live facts about FUSHI's repos and trees, scoped by profile. */
  workspaceView?(): Promise<string>;
  /** `workspace_fetch`: fetch FUSHI's clone of a repo now and say its new tip. */
  workspaceFetch?(args: { repo: string }): Promise<{ ok: boolean; text: string }>;
  /** Skills, through FUSHI (2026-12-02): `skills_list`, what the skills command reads, bounded. */
  skillsList?(args: {
    view?: "status" | "available" | "show" | undefined;
    source?: string | undefined;
    skill?: string | undefined;
  }): Promise<{ ok: boolean; text: string }>;
  /**
   * `skills_request`: a skill change on the owner's own message and the owner's tap (the guard holds the
   * call), or `check` for a source's update card.
   */
  skillsRequest?(
    args: Record<string, unknown> & { action: string },
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * `config_request` (2026-12-03): `show` config.yaml or repos.yaml, or a change of one on the owner's own
   * message and the owner's tap (the guard holds the call).
   */
  configRequest?(
    args: Record<string, unknown>,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * `pack_request` (2026-12-03): `show` the installed packs and the registered sources, or an install from
   * one on the owner's own message and the owner's tap (the guard holds the call); `change` (2026-12-11), an
   * edit of a folder source's tools.yaml, policy.yaml or pack.yaml that fushid writes and installs on the tap.
   */
  packRequest?(
    args: Record<string, unknown>,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /** Manifest tools whose `profiles` include this session's profile. */
  manifest: readonly ToolSpec[];
  /**
   * The owner's taint override of a manifest tool for this session (`sessions.taint`,
   * src/core/packs/taint.ts `toolTaint`), kept on its `manifestTools` entry for the mark. None: no override.
   */
  taintOf?(spec: ToolSpec): TaintOverride | undefined;
  /** The pack a manifest tool came from, by its name (kept on its `manifestTools` entry). */
  packOf?(tool: string): string | undefined;
  runManifest(spec: ToolSpec, args: unknown): Promise<ToolResult>;
}

export type TopicAnswer = { ok: true; text: string } | { ok: false; reason: string };

/** The topic tools a session gets (src/core/topics; the manager binds them to the session and its turn). */
export interface SessionTopicTools {
  read(a: {
    topicId?: string | undefined;
    before?: number | undefined;
    limit?: number | undefined;
  }): TopicAnswer;
  add(a: {
    kind: string;
    text?: string | undefined;
    links?: string[] | undefined;
    by?: string | undefined;
    status?: string | undefined;
    class?: string | undefined;
  }): TopicAnswer;
  suggestTopic(a: { title: string; kind?: string | undefined; reason: string }): Promise<TopicAnswer>;
  suggestLink?(a: { reason: string }): Promise<TopicAnswer>;
  list?(a: { query?: string | undefined }): TopicAnswer;
  link?(a: { target: string }): TopicAnswer;
  unlink?(a: { target?: string | undefined }): TopicAnswer;
  relate?(a: { a: string; b: string; relation: string }): TopicAnswer;
}

export type SchedulingResult = { ok: true; text: string } | { ok: false; reason: string };

export interface FushiServer {
  /** The tool definitions, served by the runtime (Claude: the in-process MCP server `fushi`). */
  tools: ToolDef[];
  /** Every tool's `mcp__fushi__` name, for `allowedTools` and the guard. */
  names: string[];
  /** The typed code tools among them (for the owner's code-search subagent). */
  codeTools: string[];
  /** Manifest tools declared `risky: true`, by their `mcp__fushi__` name (for the classifier). */
  riskyTools: Set<string>;
  /** The same tools' specs, by the same name: their per-call card (src/core/packs/call-card.ts). */
  riskySpecs: Map<string, ToolSpec>;
  /**
   * Manifest tools by their `mcp__fushi__` name, with their data class and the owner's override (for the
   * outside-content mark).
   */
  manifestTools: Map<string, ManifestToolRule>;
}
