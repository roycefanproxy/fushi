// The guard (T7, owner decision Q1 = A): the runtime port's `beforeTool` (T20) on every tool call,
// subagents included; the runtime fails closed, so a failing guard blocks the call (Claude: a `PreToolUse`
// hook registered with `onFailure: "block"`, src/runtimes/claude/hooks.ts). It
//   1. refuses a tool outside the session's profile. A subagent's call (the hook input's `agent_id`, with its
//      `agent_type`) is held to the session's tools intersected with the tools that agent type declares
//      (`agents`, from ./profiles.ts); a call from an agent type the session doesn't define, a subagent
//      without a type, or a main thread that names an agent type (fushid starts none) is refused. An `Agent`
//      call that would start an undefined agent type is refused before it starts. Every audit row names
//      the agent that made the call;
//   2. classifies the call (src/core/risk): a floor call is refused outright, no approval is made. A coding
//      session on the clone layout gets no path-based rows (`RiskContext.sandboxFiles`): its OS sandbox and
//      the file scope below are its file boundary, so a write they refuse fails as a tool error, never a tap;
//   3. a risky call becomes an approval bound to the hash of its exact input, the turn shows
//      `waiting_approval`, and the call waits (`wait`); on approval that same call with that exact input
//      continues inside the session's sandbox (`allow` with the recorded input, `replace`); a denial,
//      expiry, stop or kill blocks it;
//   4. anything else is allowed, and remembered by tool-use ID with its input's hash.
// Before 2, a publish call (the `publish` hook, given only to a coding session whose reads aren't restricted,
// safeguards §2.3: its `push_branch`, `draft_mr` and `update_mr`) becomes an approval: the input fushid pinned is recorded
// with the card's text (`ToolCallAction.publish`), and on approval exactly that input runs. Under the Rule of
// Two no other outflow has a card (`refuse` closes a tainted owner session's). A job run's publish is denied
// (it asks the owner nothing). A coding session's repo-memory write skips only
// the classifier (its floor covers FUSHI's home, where the folder lives): no link below the folder, its real
// path inside the folder's, the never-writable places and the sandbox's lists all still apply.
// Before 2, a Bash call's `timeout` is capped at the session's limit (persona
// `sessions.bashTimeoutSeconds.<profile>`, background commands included; a call without one gets the limit),
// passed on as the allowed input; the recorded action of an approval holds the capped input. After the floor
// check, a file tool's target is checked against the sandbox's own lists (./fspaths.ts): a write outside
// `allowWrite` or inside `denyWrite`, or a read inside `denyRead`, is refused, so "create with Write, delete
// with Bash" can't diverge.
// Write scope (owner decision 2026-11-18, ./writescope.ts): every path a call writes (the risk check's
// `writes`: a file tool's target, the paths a Bash command visibly writes) is checked first against the
// never-writable places: a write there is refused outright, with a reply asking the session to show the owner
// the change to apply by hand. In an owner session, a write outside its scope (its own places and the
// folders the owner granted it) holds the call and asks the owner for a folder grant (src/core/grants);
// once granted and the session's sandbox has the folder, the call is decided again from the start.
// Safeguards §4 (taint completeness): an allowed call marks the session before it runs (the `mark` hook,
// with what the call's input decides: a web tool, an unknown tool, a Bash call or file read the trust check
// doesn't vouch for); a mark that fails denies the call.
// Safeguards §4 step 4 (what taint changes): before anything else, the `taint` hook refuses a tainted
// session's declared outflows by name (whatever the tool list), and, from the mark until the session's
// process is restarted into its profile's tainted variant, every call from every agent. The tools a call
// may use (`allowed`) are read per call: the variant's built-ins are narrower.
// `backstop` (Claude's `canUseTool`) allows a call `beforeTool` passed with the same input and denies
// anything else. `afterTool` (Claude's `PostToolUse`, registered fail-closed) sets the outside-content mark
// first, in `try`/`finally` before any other after-tool work, then reports a released
// approval's run and, after a compaction the `SessionStart` hook missed, gives the session card back. It also reads a Bash result for
// Claude Code's `<sandbox_violations>` block: hosts the sandbox refused go to `hostBlocked` (the owner's
// one-tap card, src/core/network/access.ts), with the sanitised tool they came from.

import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Approval } from "../../../protocol/v1.ts";
import { actionHash } from "../approvals/hash.ts";
import {
  type ApprovalOutcome,
  type Approvals,
  DISCARD_REASON,
  type PublishShown,
  SEND_BACK_REASON,
} from "../approvals/store.ts";
import type { AuditLog } from "../audit/index.ts";
import { isLoopbackHost } from "../network/hosts.ts";
import { bashResultText, blockedHosts } from "../network/violations.ts";
import { withoutGate } from "../process/tree.ts";
import {
  classify,
  hostAllowed,
  type RiskContext,
  type RiskVerdict,
  type WriteTarget,
  webFetchHost,
} from "../risk/classify.ts";
import type { ToolAllow, ToolCall, ToolDeny, ToolHooks, ToolRan, ToolWait } from "../runtime/port.ts";
import { inside, insideFs } from "../util/paths.ts";
import { describeToolCall } from "./activity.ts";
import { type FileScope, fileScopeViolation, realPathOf } from "./fspaths.ts";
import { profileDef } from "./profile-registry.ts";
import type { SubagentTools } from "./profiles.ts";
import { grantFolderFor, neverWritableWhy } from "./writescope.ts";

export const FLOOR_REASON = "Changing FUSHI itself is possible only at the terminal, not from chat.";
/** A held call the owner's new message denied (follow-ups Q4): words never approve. */
export const OWNER_MESSAGE_REASON =
  "The owner sent a new message instead of tapping: read it before trying again.";

export interface GuardSession {
  sessionId: string;
  chatId: string;
  profile: "owner" | "group" | "coding";
  /** Who asked, in a group (the approval names them). */
  requestedBy?: () => string | undefined;
  outside(): boolean;
  /**
   * A job run (T13) asks the owner nothing: a risky call is denied with this reason, no approval and no
   * card (a 09:30 card blocking a run for up to 24 hours helps nobody).
   */
  noApprovals?: string;
}

export interface GuardOptions {
  session: GuardSession;
  /**
   * Every tool the session may call: its built-ins and its `mcp__fushi__*` tools. A function is read at
   * each call (the session's mark picks its profile's variant, whose built-ins are narrower).
   */
  allowed: ReadonlySet<string> | (() => ReadonlySet<string>);
  /**
   * The subagents the session may run, by agent type, with the tools each declares; a subagent's call may
   * use only tools in both `allowed` and its declaration. A call from any other agent type is refused.
   */
  agents?: Readonly<Record<string, SubagentTools>>;
  risk: () => RiskContext;
  approvals: Approvals;
  audit: Pick<AuditLog, "write">;
  /** A Bash command's wall-clock limit, in milliseconds: every Bash call's `timeout` is capped at it. */
  bashTimeoutMs?: number;
  /** The sandbox's filesystem lists: file tools are held to them too (read per call: grants change them). */
  files?: FileScope | (() => FileScope);
  /** An owner session's write grants: a write outside its scope asks the owner for the folder. */
  grants?: GuardGrants;
  /**
   * Writes inside this folder are the coding session's own repo memory: allowed, diffed at the turn's end. A
   * function: read per call, as the folder follows the session's mark (clean writers step 4: a marked
   * session's is its held copy).
   */
  repoMemoryDir?: string | (() => string | undefined);
  /**
   * A coding session's web (T12 Q6): a `WebFetch` of any host outside these is denied outright (no open
   * web, no tap). Undefined: the classifier's WebFetch row decides.
   */
  webHosts?: () => readonly string[];
  /** The turn waits on the owner (`waiting_approval`) and goes on again (`thinking`). */
  waiting(approvalId: string): void;
  resumed(approvalId: string): void;
  /**
   * The outside-content mark for a call (safeguards §4): `before`, as the guard allows it and before it
   * runs, what its input decides (a web tool, an unknown tool, a Bash call or file read the trust check
   * doesn't vouch for); `after`, once it ran, the same again. A failure fails the call closed: before, it
   * is denied; after, the hook fails and the runtime blocks the result.
   */
  mark?(
    tool: string,
    input: unknown,
    phase: "before" | "after",
    o?: { failed?: boolean; cwd?: string; toolUseId?: string; response?: unknown },
  ): Promise<void> | void;
  /** PostToolUse: a tool result the session read (T9's overlap check reads `response`). */
  toolResult?(tool: string, input: unknown, toolUseId: string, failed: boolean, response?: unknown): void;
  /**
   * A sandboxed Bash command was refused these hosts (Claude Code's `<sandbox_violations>` block); `source`
   * is the sanitised tool, e.g. `Bash: curl`, or `code-search › Bash: curl` from a subagent.
   */
  hostBlocked?(b: { hosts: string[]; source: string }): void;
  /** After a compaction whose SessionStart didn't restore the card: the card, once. */
  owedCard?(): string | undefined;
  /**
   * Reasons beyond the classifier's that make a call risky (T14: a `post_to_group` from a session that read
   * owner-only knowledge, or restricted knowledge for other chats). Empty or undefined: none.
   */
  holdFor?(tool: string, input: Record<string, unknown>): string[] | undefined;
  /**
   * The mark's refusals (safeguards §2.5, §4 step 4), before any other check, every round: a tainted
   * session's declared outflow, whatever its tool list; and from the mark until the session's process is
   * restarted into its profile's tainted variant, every call, from every agent. The reason, and whether
   * it is only the restart's (audited `session.restarting`: no policy refused it); or undefined.
   */
  taint?(tool: string, input: Record<string, unknown>): { reason: string; restarting: boolean } | undefined;
  /**
   * A call refused before any check, with the reason (an owner session's `workspace_request` that isn't on
   * the owner's own words, or whose command the action doesn't take): no card is made for it.
   */
  refuse?(tool: string, input: Record<string, unknown>): string | undefined | Promise<string | undefined>;
  /**
   * Publishing (safeguards §2.3: a coding session whose reads aren't restricted, its `push_branch`,
   * `draft_mr` and `update_mr`): for such a tool, the input to record (pinned by fushid) and the card's text, or why the call
   * is refused without a card; undefined for any other tool.
   */
  publish?(
    tool: string,
    input: Record<string, unknown>,
  ): PublishHold | undefined | Promise<PublishHold | undefined>;
  /**
   * An owner session's request whose input fushid pins and whose card it writes (`skills_request`): like
   * `publish`, for such a tool the input that runs on approval and the card's text, or why it is refused
   * without a card; undefined for any other tool (or a call that needs no card).
   */
  pinned?(
    tool: string,
    input: Record<string, unknown>,
  ): PublishHold | undefined | Promise<PublishHold | undefined>;
  /**
   * A risky manifest tool's per-call card (owner decision 2026-12-11, src/core/packs/call-card.ts): fushid's
   * own rendering of the exact input (who the tool acts as, then each argument whole), `outside` when the
   * session read outside content; or why the call is refused without a card (too long to show whole);
   * undefined for any other tool.
   */
  riskyCard?(
    tool: string,
    input: Record<string, unknown>,
    outside: boolean,
  ): PublishShown | { refused: string } | undefined;
  /** An approved call was released with its recorded input (the post path checks it was approved). */
  approvedCall?(tool: string, input: Record<string, unknown>, approvalId: string): void;
  /**
   * The gate line for a Bash call as it is allowed (src/core/process/tree.ts `RunProcesses.gate`): it runs
   * first, so the command's shell waits until its process group is recorded. Undefined: no gate.
   */
  gate?(toolUseId: string): string | undefined;
  /**
   * The line for a Bash call the owner approved because it starts a process that outlives the session
   * (`RiskVerdict.outlives`, src/core/process/tree.ts `RunProcesses.approve`), in place of the gate line:
   * the sweep leaves what it starts alone (owner decision 10). Undefined: the gate line, as for any call.
   */
  approved?(toolUseId: string): string | undefined;
  /** For tests: classify replacement. */
  classify?: (call: { tool: string; input: unknown }, ctx: RiskContext) => RiskVerdict;
}

/** What the guard needs of the write grants (src/core/grants), bound to its session. */
export interface GuardGrants {
  /** Asks the owner to grant `folder` on a card; or why FUSHI won't ask. */
  ask(a: {
    folder: string;
    target: string;
    source: string;
  }): { requestId: string; outcome: Promise<GrantOutcome> } | { refused: string };
  /** The held call went away (a stop): its card is resolved, nothing granted. */
  supersede(requestId: string, reason: string): void;
  /** The session's sandbox takes its grants now; false when only its next process will. */
  apply(): Promise<boolean>;
}

/** A publish call's card (`GuardOptions.publish`), or why it is refused without one. */
export type PublishHold =
  | {
      /** The input that runs on approval (fushid's pins: a push's commit, a post's group ID, its text). */
      input: Record<string, unknown>;
      shown: PublishShown;
      /** Extra lines for the card (why else it needs the owner). */
      reasons: string[];
      /**
       * A publish card's leading reasons (default `PUBLISH_REASON`): a push card that is there for a sensitive
       * file or a scope widening, not for `readsHome`, gives none (clean writers step 3).
       */
      lead?: string[];
      /**
       * What the session reads when the owner sends the call back (`sendBack`: a PR step FUSHI's reviewer
       * blocked, with its findings; clean writers step 5) or discards it (`denied`), in place of the plain denial.
       */
      answers?: { sendBack?: string; denied?: string };
    }
  | { refused: string };

/** Every publish card's first reason (safeguards §2.3: only a coding session whose reads aren't restricted). */
export const PUBLISH_REASON =
  "This coding session can read your home folder (its tree is a checkout, or its repo is marked readsHome), so what it pushes or opens needs your tap.";

export type GrantOutcome =
  | { granted: "session" | "always" }
  /** `again`: the card was tapped after the session's mark went up: the call is decided again. */
  | { granted: false; reason: string; again?: boolean };

/**
 * Whether `path` or a folder between it and `dir` is a symbolic link (a dangling one too, which a realpath
 * can't follow: a write through it lands wherever it points).
 */
function linkBelow(path: string, dir: string): boolean {
  for (let p = path; p !== dir && inside(p, dir); p = dirname(p)) {
    try {
      if (lstatSync(p).isSymbolicLink()) return true;
    } catch {
      // Not there yet: nothing to follow.
    }
  }
  return false;
}

/** How many grant cards one call may ask in turn (one per folder it writes outside its scope). */
const MAX_GRANT_ROUNDS = 3;

/** The reply a write to a never-writable place gets: the change goes to the owner, by hand. */
export function neverWritableReason(path: string, why: string): string {
  return `${path} is never writable from a FUSHI session (${why}), whatever the owner grants. Don't try another way: reply to the owner with the exact change (the file and the lines to add, or a diff) so they can apply it by hand.`;
}

const deny = (reason: string): ToolDeny => ({ decision: "deny", reason });
/** Allows `input`; `replace` when it is to run in place of what the model sent. */
const allow = (input: Record<string, unknown>, reason: string, replace = false): ToolAllow => ({
  decision: "allow",
  input,
  replace,
  reason,
});

/** A Bash call while the session's process is being replaced: nothing would record its command's group. */
export const NO_PROCESS = "This session's process is being replaced; run the command again in a moment.";

/** What a failing guard answers: the call is blocked. */
export const GUARD_FAILED = "The guard failed; the call is blocked.";

const shellQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
const tmpdirLine = (tmpdir: string): string => `export TMPDIR=${shellQuote(tmpdir)}\n`;

/**
 * A Bash command as it runs: it starts by setting the session's own `$TMPDIR`
 * (src/core/sessions/profiles.ts `bashTmpdir`), because the CLI's sandbox gives every Bash call one
 * shared `/tmp/claude-<uid>` whatever its environment says. The risk check judged the command with
 * `$TMPDIR` as that folder, so what runs matches what was judged. Then the gate line, when the session has
 * one (`GuardOptions.gate`): the shell stops until fushid has recorded its process group.
 */
export function withTmpdir(command: string, tmpdir: string): string {
  return `${tmpdirLine(tmpdir)}${command}`;
}

/** The command as the model wrote it: without the lines `withTmpdir` and the gate added. */
export function withoutTmpdir(command: string, tmpdir: string | undefined): string {
  const line = tmpdir === undefined ? undefined : tmpdirLine(tmpdir);
  return withoutGate(line !== undefined && command.startsWith(line) ? command.slice(line.length) : command);
}

/** The agent type `Agent` starts when its call names none. */
const DEFAULT_AGENT = "general-purpose";

/** Who made a call, for the audit row: the subagent's type and ID, as the hook input gave them (capped). */
function agentRefs(agentType: unknown, agentId: unknown): Record<string, string> {
  const cap = (v: unknown) => (typeof v === "string" ? v.slice(0, 64) : undefined);
  const t = cap(agentType);
  const i = cap(agentId);
  return { ...(t !== undefined ? { agentType: t } : {}), ...(i !== undefined ? { agentId: i } : {}) };
}

const DENIED: Record<ApprovalOutcome["status"], string> = {
  approved: "",
  denied: "The owner denied this.",
  expired: "No decision in 24 hours.",
  cancelled: "FUSHI restarted before a decision; not refused. Ask again if you still need it.",
};

export class Guard implements ToolHooks {
  readonly #o: GuardOptions;
  /**
   * Calls the guard passed, by tool-use ID: the input that may run and its hash, and the hash of the input
   * the model sent when the guard changed it (a capped Bash `timeout`).
   */
  readonly #passed = new Map<
    string,
    { hash: string; alt?: string; input: Record<string, unknown>; model: Record<string, unknown> }
  >();
  /** Released approvals waiting for their call's result, by tool-use ID. */
  readonly #released = new Map<string, string>();
  /**
   * Each defined subagent's tools: the session's, intersected with its declaration; per set of the
   * session's tools (the mark changes it).
   */
  readonly #agentAllowed = new WeakMap<ReadonlySet<string>, Map<string, ReadonlySet<string>>>();

  constructor(options: GuardOptions) {
    this.#o = options;
  }

  /** Every tool call, before it runs. Never throws: a failure is an audited deny. */
  readonly beforeTool = async (call: ToolCall): Promise<ToolAllow | ToolDeny | ToolWait> => {
    const failed = (err: unknown): ToolDeny => {
      this.#audit("guard.error", "deny", (err as Error).message, {
        tool: call.name,
        ...agentRefs(call.agentType, call.agentId),
      });
      return deny(GUARD_FAILED);
    };
    // Safeguards §4: an allowed call marks the session before it runs, by what its input decides.
    const marked = async (d: ToolAllow | ToolDeny): Promise<ToolAllow | ToolDeny> => {
      if (d.decision !== "allow" || !this.#o.mark) return d;
      const passed = this.#passed.get(call.id);
      const input = call.name === "Bash" && passed ? passed.model : this.#modelInput(call.name, d.input);
      await this.#o.mark(call.name, input, "before", {
        toolUseId: call.id,
        ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
      });
      return d;
    };
    try {
      const d = await this.#decide(
        call.name,
        call.input,
        call.id,
        call.agentType,
        call.agentId,
        call.signal,
        0,
      );
      return d.decision === "wait"
        ? { ...d, outcome: d.outcome.then(marked).catch(failed) }
        : await marked(d);
    } catch (err) {
      return failed(err);
    }
  };

  /** The permission backstop: a call the guard passed, with the same input; anything else is denied. */
  readonly backstop = (call: {
    id: string;
    name: string;
    input: Record<string, unknown>;
  }): ToolAllow | ToolDeny => {
    // Only a profile whose runtime may ask (`approvals: "ask"`) reaches here; any other (a group's `never`, or a
    // value this doesn't know) is denied.
    if (profileDef(this.#o.session.profile).approvals !== "ask") return deny("Not available in this chat.");
    const want = this.#passed.get(call.id);
    const h = actionHash({ tool: call.name, input: call.input });
    if (want !== undefined && (want.hash === h || want.alt === h)) return allow(want.input, "passed", true);
    this.#audit("guard.backstop", "deny", "a call the guard never passed", { tool: call.name });
    return deny("This call was not checked by the guard.");
  };

  /**
   * After a call ran or failed. The mark goes up first (safeguards §4), and the rest runs whatever it did;
   * a mark that throws fails the hook, which the runtime registers fail-closed (the result is blocked).
   */
  readonly afterTool = async (raw: ToolRan): Promise<{ context?: string }> => {
    // Reported as the model wrote it, without the `$TMPDIR` line the guard added.
    const ran = this.#asWritten(raw);
    try {
      await this.#o.mark?.(ran.name, ran.input, "after", {
        failed: ran.failed,
        toolUseId: ran.id,
        ...(ran.failed ? {} : { response: ran.response }),
        ...(ran.cwd !== undefined ? { cwd: ran.cwd } : {}),
      });
    } finally {
      this.#afterMark(ran);
    }
    const card = this.#o.owedCard?.();
    if (card === undefined) return {};
    return { context: `Session card (restored after compaction):\n${card}` };
  };

  /** The after-tool work besides the mark: a released approval's run, blocked hosts, the read. */
  #afterMark(ran: ToolRan): void {
    const failed = ran.failed;
    const approvalId = this.#released.get(ran.id);
    if (approvalId !== undefined) {
      this.#released.delete(ran.id);
      const err = failed ? String(ran.error ?? "failed") : undefined;
      this.#o.approvals.ran(approvalId, this.#o.session.sessionId, failed ? "failed" : "succeeded", err);
    }
    this.#passed.delete(ran.id);
    if (ran.name === "Bash" && this.#o.hostBlocked) {
      const text = failed ? String(ran.error ?? "") : bashResultText(ran.response);
      const hosts = blockedHosts(text);
      if (hosts.length > 0) {
        const label = describeToolCall("Bash", ran.input)?.label ?? "command";
        const agent = ran.agentType;
        const prefix = typeof agent === "string" && /^[\w-]{1,40}$/.test(agent) ? `${agent} › ` : "";
        this.#o.hostBlocked({ hosts, source: `${prefix}Bash: ${label}` });
      }
    }
    this.#o.toolResult?.(ran.name, ran.input, ran.id, failed, failed ? undefined : ran.response);
  }

  /** A call's input as the model wrote it: without the `$TMPDIR` line a Bash command runs with. */
  #modelInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
    if (tool !== "Bash" || typeof input.command !== "string") return input;
    const command = withoutTmpdir(input.command, this.#o.risk().tmpdir);
    return command === input.command ? input : { ...input, command };
  }

  async #decide(
    tool: string,
    rawInput: unknown,
    toolUseId: string,
    agentType: string | undefined,
    agentId: string | undefined,
    signal: AbortSignal,
    round: number,
  ): Promise<ToolAllow | ToolDeny | ToolWait> {
    const sent = (typeof rawInput === "object" && rawInput !== null ? rawInput : {}) as Record<
      string,
      unknown
    >;
    const who = agentRefs(agentType, agentId);
    const tainted = this.#o.taint?.(tool, sent);
    if (tainted !== undefined) {
      this.#audit(tainted.restarting ? "session.restarting" : "guard.refused", "deny", tainted.reason, {
        tool,
        ...who,
      });
      return deny(tainted.reason);
    }
    const allowed = this.#allowedFor(agentType, agentId);
    if (allowed === undefined) {
      const why =
        agentId === undefined
          ? "a main thread running as an agent, which fushid never starts"
          : agentType === undefined
            ? "a subagent without an agent type"
            : "a subagent this session doesn't define";
      this.#audit("guard.agent", "deny", why, { tool, ...who });
      return deny(`${tool} is not available to this agent.`);
    }
    if (!allowed.has(tool)) {
      const why = agentId === undefined ? "tool outside the profile" : "tool outside the subagent's tools";
      this.#audit("guard.profile", "deny", why, { tool, ...who });
      return deny(`${tool} is not available in this session.`);
    }
    if (tool === "Agent") {
      const want = sent.subagent_type ?? DEFAULT_AGENT;
      if (typeof want !== "string" || !Object.hasOwn(this.#o.agents ?? {}, want)) {
        this.#audit("guard.agent", "deny", "a subagent this session doesn't define", {
          tool,
          ...who,
          subagentType: typeof want === "string" ? want.slice(0, 64) : "unreadable",
        });
        return deny("That subagent is not available in this session.");
      }
    }
    const input = this.#capBash(tool, sent);
    const changed = input !== sent ? sent : undefined;
    // `WebFetch` runs in the CLI, outside the sandbox, so it could reach every local service: this machine
    // is never fetched, in any profile, and no tap allows it (safeguards §3).
    if (tool === "WebFetch") {
      const host = webFetchHost(typeof input.url === "string" ? input.url : undefined);
      if (host !== undefined && isLoopbackHost(host)) {
        this.#audit("guard.web", "deny", `this machine: ${host}`, { tool, ...who });
        return deny(
          `${host} is this machine: WebFetch never reaches local addresses. Run a local check with Bash instead.`,
        );
      }
    }
    if (tool === "WebFetch" && this.#o.webHosts) {
      const host = webFetchHost(typeof input.url === "string" ? input.url : undefined);
      if (host === undefined || !hostAllowed(host, this.#o.webHosts())) {
        this.#audit("guard.web", "deny", `no open web: ${host ?? "unreadable URL"}`, { tool, ...who });
        return deny(
          `${host ?? "That URL"} isn't an internal or doc host: coding sessions have no open web. Use local docs (the language's own doc tool, man pages), the typed doc tools, or ask the owner to add the host to docHosts.`,
        );
      }
    }
    const memoryDir = this.#memoryDir();
    const memory = this.#repoMemoryWrite(tool, input);
    if (memory !== undefined && memoryDir !== undefined)
      return this.#memoryWrite(toolUseId, tool, input, memory, memoryDir, changed, who);
    // Awaited only when it is a promise: a plain call keeps the guard's decision in the same tick.
    const asked = round === 0 ? this.#o.refuse?.(tool, input) : undefined;
    const refused = asked instanceof Promise ? await asked : asked;
    if (refused !== undefined) {
      this.#audit("guard.refused", "deny", refused, { tool, ...who });
      return deny(refused);
    }
    // Decided again from the start, with the session's state now (safeguards §3: a card tapped after the
    // session's mark went up). Round 0 again: its refusals run too; the new card carries the mark, so it
    // isn't decided again a second time.
    const again0 = () => this.#decide(tool, rawInput, toolUseId, agentType, agentId, signal, 0);
    // Publishing (safeguards §2.3): a card for an unrestricted coding session's push or MR.
    // Every round: a call decided again (below) is still a publish call.
    const pub0 = this.#o.publish?.(tool, input);
    const pub = pub0 instanceof Promise ? await pub0 : pub0;
    // A call stopped while its hold was made (a PR step's review takes minutes, clean writers step 5) asks
    // the owner nothing.
    if (pub !== undefined && pub0 instanceof Promise && signal.aborted) return deny("Stopped.");
    if (pub !== undefined) {
      if ("refused" in pub) {
        this.#audit("guard.publish", "deny", pub.refused.slice(0, 300), { tool, ...who });
        return deny(pub.refused);
      }
      return this.#askShown(
        tool,
        pub,
        pub.lead ?? [PUBLISH_REASON],
        "guard.publish",
        toolUseId,
        sent,
        signal,
        who,
        again0,
      );
    }
    // An owner session's request with fushid's pinned input and card (`skills_request`). Every round too.
    const pin0 = this.#o.pinned?.(tool, input);
    const pin = pin0 instanceof Promise ? await pin0 : pin0;
    if (pin !== undefined) {
      if ("refused" in pin) {
        this.#audit("guard.request", "deny", pin.refused.slice(0, 300), { tool, ...who });
        return deny(pin.refused);
      }
      return this.#askShown(tool, pin, [], "guard.request", toolUseId, sent, signal, who, again0);
    }
    const verdict0 = (this.#o.classify ?? classify)({ tool, input }, this.#o.risk());
    const held = verdict0.floor ? [] : (this.#o.holdFor?.(tool, input) ?? []);
    const verdict: RiskVerdict =
      held.length > 0
        ? { ...verdict0, risky: true, reasons: [...held, ...(verdict0.risky ? verdict0.reasons : [])] }
        : verdict0;
    if (verdict.floor) {
      this.#audit("guard.floor", "deny", verdict.reasons.join("; "), { tool, ...who });
      return deny(FLOOR_REASON);
    }
    const writes = verdict.writes ?? [];
    const never = this.#neverWritable(writes);
    if (never !== undefined) {
      this.#audit("guard.never_writable", "deny", never.why, { tool, path: never.path, ...who });
      return deny(neverWritableReason(never.path, never.why));
    }
    const files = this.#files();
    if (this.#o.grants && files) {
      const w = writes.find((x) => !this.#inScope(files, x.path));
      if (w !== undefined) {
        const again = () => this.#decide(tool, rawInput, toolUseId, agentType, agentId, signal, round + 1);
        return this.#askGrant(tool, input, w, round, signal, who, again);
      }
    }
    const outside = files ? fileScopeViolation(files, tool, input) : undefined;
    if (outside !== undefined) {
      this.#audit("guard.files", "deny", outside, { tool, ...who });
      return deny(outside);
    }
    if (!verdict.risky) return this.#pass(toolUseId, tool, input, "not risky", changed);

    const s = this.#o.session;
    if (s.noApprovals !== undefined) {
      this.#audit("guard.risky", "deny", `job_run: ${verdict.reasons.join("; ")}`, { tool, ...who });
      return deny(s.noApprovals);
    }
    // A risky manifest tool's card is fushid's own, shown whole, or the call is refused (never cut).
    const card = this.#o.riskyCard?.(tool, input, s.outside());
    if (card && "refused" in card) {
      this.#audit("guard.risky", "deny", card.refused.slice(0, 300), { tool, ...who });
      return deny(card.refused);
    }
    const requestedBy = s.requestedBy?.();
    this.#audit("guard.risky", "ask", verdict.reasons.join("; "), { tool, ...who });
    const { approval, outcome: decided } = this.#o.approvals.request({
      kind: "risky_action",
      sessionId: s.sessionId,
      chatId: s.chatId,
      ...(requestedBy ? { requestedBy } : {}),
      reason: verdict.reasons[0] ?? "risky",
      action: { kind: "tool_call", tool, input, ...(card ? { publish: card } : {}) },
      riskReasons: verdict.reasons,
      outsideContent: s.outside(),
    });
    return this.#hold(approval, decided, toolUseId, tool, sent, signal, again0, verdict.outlives === true);
  }

  /**
   * A call whose input fushid pinned and whose card it wrote: a publish call (safeguards §2.3: an
   * unrestricted coding session's push or MR; `lead` its reason) or an owner session's request
   * (`skills_request`). The recorded input is the one fushid pinned (`PublishHold.input`: the commit a push
   * sends, the skills' entries and places), and the card shows `shown`; on approval exactly that input runs.
   */
  #askShown(
    tool: string,
    hold: Extract<PublishHold, { input: Record<string, unknown> }>,
    lead: readonly string[],
    auditKind: "guard.publish" | "guard.request",
    toolUseId: string,
    sent: Record<string, unknown>,
    signal: AbortSignal,
    who: Record<string, string>,
    again: () => Promise<ToolAllow | ToolDeny | ToolWait>,
  ): ToolDeny | ToolWait {
    const s = this.#o.session;
    if (s.noApprovals !== undefined) {
      this.#audit(auditKind, "deny", "job_run", { tool, ...who });
      return deny(s.noApprovals);
    }
    const requestedBy = s.requestedBy?.();
    const reasons = [...lead, ...hold.reasons];
    this.#audit(auditKind, "ask", hold.shown.summary.slice(0, 300), { tool, ...who });
    const { approval, outcome: decided } = this.#o.approvals.request({
      kind: "risky_action",
      sessionId: s.sessionId,
      chatId: s.chatId,
      ...(requestedBy ? { requestedBy } : {}),
      reason: hold.reasons[0] ?? lead[0] ?? hold.shown.summary,
      action: { kind: "tool_call", tool, input: hold.input, publish: hold.shown },
      riskReasons: reasons,
      outsideContent: s.outside(),
    });
    return this.#hold(approval, decided, toolUseId, tool, sent, signal, again, false, hold.answers);
  }

  /**
   * The call waits for its approval; approved, exactly the recorded input runs. Approved after the session's
   * mark went up (its card said it hadn't read outside content, and now it has), it is decided again from
   * the start with the state now (safeguards §3): the tap was given on what the card said then.
   */
  #hold(
    approval: Approval,
    decided: Promise<ApprovalOutcome>,
    toolUseId: string,
    tool: string,
    sent: Record<string, unknown>,
    signal: AbortSignal,
    again: () => Promise<ToolAllow | ToolDeny | ToolWait>,
    outlives = false,
    answers?: { sendBack?: string; denied?: string },
  ): ToolWait {
    this.#o.waiting(approval.approvalId);
    const outcome = (async (): Promise<ToolAllow | ToolDeny> => {
      const aborted = new Promise<ApprovalOutcome>((resolve) => {
        const onAbort = () => resolve({ status: "denied", via: "console", reason: "stopped" });
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      const result = await Promise.race([decided, aborted]);
      this.#o.resumed(approval.approvalId);
      if (result.status !== "approved") {
        // Clean writers step 5: a reviewed PR step sent back carries its findings; a discarded one says so.
        const answered =
          result.status === "denied" && result.reason === SEND_BACK_REASON
            ? answers?.sendBack
            : result.status === "denied" && result.reason === DISCARD_REASON
              ? answers?.denied
              : undefined;
        if (answered !== undefined) return deny(answered);
        const why =
          result.reason === "stopped"
            ? "Stopped."
            : result.reason === "session killed"
              ? "The session was ended."
              : result.reason === "owner_message"
                ? OWNER_MESSAGE_REASON
                : DENIED[result.status];
        return deny(why);
      }
      if (!approval.outsideContent && this.#o.session.outside()) {
        this.#audit("guard.again", "decide_again", "the session was marked after its card", {
          tool,
          approvalId: approval.approvalId,
        });
        const next = await again();
        return next.decision === "wait" ? next.outcome : next;
      }
      // Exactly the recorded call: its input as stored, never anything sent later.
      const recorded = this.#o.approvals.action(approval.approvalId);
      if (recorded?.kind !== "tool_call" || actionHash(recorded) !== approval.actionHash) {
        return deny("The recorded action could not be read back.");
      }
      const recordedInput = (recorded.input ?? {}) as Record<string, unknown>;
      this.#released.set(toolUseId, approval.approvalId);
      this.#o.approvedCall?.(tool, recordedInput, approval.approvalId);
      // Approved to outlive the session (decision 10): exactly this command runs exempt from the sweep.
      const run = this.#runInput(toolUseId, tool, recordedInput, outlives);
      if (run === undefined) return deny(NO_PROCESS);
      this.#passed.set(toolUseId, {
        hash: actionHash({ tool, input: run }),
        alt: actionHash({ tool, input: sent }),
        input: run,
        model: sent,
      });
      return allow(run, `Approved by the owner (${approval.approvalId}).`, true);
    })();
    return { decision: "wait", approvalId: approval.approvalId, outcome };
  }

  #files(): FileScope | undefined {
    const f = this.#o.files;
    return typeof f === "function" ? f() : f;
  }

  /** The first write to a never-writable place (by the path as named, or its real path), if any. */
  #neverWritable(writes: readonly WriteTarget[]): { path: string; why: string } | undefined {
    if (writes.length === 0) return undefined;
    const home = this.#o.risk().home;
    // A coding session's own tree holds its `.git`: its sandbox lists decide there.
    const git = profileDef(this.#o.session.profile).sandbox.writes !== "tree";
    const real = this.#files()?.realpath;
    for (const w of writes) {
      const why =
        neverWritableWhy(w.path, home, git) ??
        neverWritableWhy(realPathOf(w.path, real), realPathOf(home, real), git);
      if (why !== undefined) return { path: w.path, why };
    }
    return undefined;
  }

  /** Whether the sandbox lets the session write `p` (by its real path), or denies it outright anyway. */
  #inScope(scope: FileScope, p: string): boolean {
    const abs = resolve(scope.cwd, p);
    const real = realPathOf(abs, scope.realpath);
    if (scope.denyWrite.some((d) => insideFs(abs, d) || insideFs(real, d))) return true;
    // Allow-list: exact match only so case-sensitive volumes are never over-allowed (V6).
    return scope.allowWrite.some((d) => inside(real, d));
  }

  /**
   * An owner session's write outside its scope: the owner is asked for the folder on a card, and the call
   * waits. Granted, the session's sandbox takes the folder, then the call is decided again from the start
   * (it may be risky for another reason, or write another folder); No, a stop or a refusal deny it.
   */
  #askGrant(
    tool: string,
    input: Record<string, unknown>,
    w: WriteTarget,
    round: number,
    signal: AbortSignal,
    who: Record<string, string>,
    again: () => Promise<ToolAllow | ToolDeny | ToolWait>,
  ): ToolDeny | ToolWait {
    const grants = this.#o.grants as GuardGrants;
    const s = this.#o.session;
    const outsideLine = `${w.path} is outside the folders this session may write.`;
    if (s.noApprovals !== undefined) {
      this.#audit("guard.grant", "deny", `job_run: ${w.path}`, { tool, ...who });
      return deny(`${outsideLine} ${s.noApprovals}`);
    }
    if (round >= MAX_GRANT_ROUNDS) {
      this.#audit("guard.grant", "deny", "too many folders in one call", { tool, ...who });
      return deny(`${outsideLine} One call may ask for ${MAX_GRANT_ROUNDS} folders at most: split it.`);
    }
    const folder = grantFolderFor(w.path, w.verb);
    const label = describeToolCall(tool, input)?.label ?? tool;
    const source = tool === "Bash" ? `Bash: ${label}` : label;
    const r = grants.ask({ folder, target: w.path, source });
    if ("refused" in r) {
      this.#audit("guard.grant", "deny", r.refused, { tool, folder, ...who });
      return deny(`${outsideLine} ${r.refused}`);
    }
    this.#audit("guard.grant", "ask", folder, { tool, requestId: r.requestId, ...who });
    this.#o.waiting(r.requestId);
    const outcome = (async (): Promise<ToolAllow | ToolDeny> => {
      let stopped = false;
      const aborted = new Promise<GrantOutcome>((res) => {
        const onAbort = () => {
          stopped = true;
          res({ granted: false, reason: "Stopped." });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      const d = await Promise.race([r.outcome, aborted]);
      if (stopped) grants.supersede(r.requestId, "stopped");
      this.#o.resumed(r.requestId);
      if (!d.granted) {
        if (d.again !== true) return deny(d.reason);
        // Tapped after the session's mark went up: decided again with the state now (safeguards §3).
        const next = await again();
        return next.decision === "wait" ? next.outcome : next;
      }
      const live = await grants.apply();
      if (!live && tool === "Bash")
        return deny(
          `The owner granted ${folder}, but this command's sandbox takes it only from your next turn: run it again then.`,
        );
      const next = await again();
      return next.decision === "wait" ? next.outcome : next;
    })();
    return { decision: "wait", approvalId: r.requestId, outcome };
  }

  /**
   * The tools a call may use: the session's on the main thread; a defined subagent's, the session's
   * intersected with its declaration. `undefined` (refuse) for any context the guard doesn't know.
   */
  #allowedFor(agentType: string | undefined, agentId: string | undefined): ReadonlySet<string> | undefined {
    const own = typeof this.#o.allowed === "function" ? this.#o.allowed() : this.#o.allowed;
    if (agentId === undefined) return agentType === undefined ? own : undefined;
    if (agentType === undefined) return undefined;
    const agents = this.#o.agents ?? {};
    if (!Object.hasOwn(agents, agentType)) return undefined;
    let byType = this.#agentAllowed.get(own);
    if (!byType) {
      byType = new Map();
      this.#agentAllowed.set(own, byType);
    }
    const cached = byType.get(agentType);
    if (cached) return cached;
    const def = agents[agentType] as SubagentTools;
    const declared = def.tools === undefined ? undefined : new Set(def.tools);
    const denied = new Set(def.disallowedTools ?? []);
    const set = new Set(
      [...own].filter((t) => (declared === undefined || declared.has(t)) && !denied.has(t)),
    );
    byType.set(agentType, set);
    return set;
  }

  /** `sent` with its Bash `timeout` capped at the session's limit, or `sent` itself when nothing changed. */
  #capBash(tool: string, sent: Record<string, unknown>): Record<string, unknown> {
    const limit = this.#o.bashTimeoutMs;
    if (tool !== "Bash" || limit === undefined) return sent;
    const t = sent.timeout;
    const capped = typeof t === "number" && Number.isFinite(t) && t > 0 ? Math.min(t, limit) : limit;
    return capped === t ? sent : { ...sent, timeout: capped };
  }

  /**
   * What runs for a Bash call: `input` with the session's own `$TMPDIR` set first (`withTmpdir`), then the
   * gate line (`GuardOptions.gate`); for a call the owner approved because it outlives the session
   * (`outlives`), the approved line instead (`GuardOptions.approved`).
   */
  #runInput(
    toolUseId: string,
    tool: string,
    input: Record<string, unknown>,
    outlives = false,
  ): Record<string, unknown> | undefined {
    if (tool !== "Bash" || typeof input.command !== "string") return input;
    const tmpdir = this.#o.risk().tmpdir;
    const gates = outlives ? this.#o.approved : this.#o.gate;
    const gate = gates?.call(this.#o, toolUseId);
    // A session with a gate and no process to record its command's group: it can't run (fail closed).
    if (gates !== undefined && gate === undefined) return undefined;
    if (tmpdir === undefined && gate === undefined) return input;
    const gated = `${gate ?? ""}${input.command}`;
    return { ...input, command: tmpdir === undefined ? gated : withTmpdir(gated, tmpdir) };
  }

  /** Allows the call; `sent` is the model's input when the guard changed it (then `input` runs instead). */
  #pass(
    toolUseId: string,
    tool: string,
    input: Record<string, unknown>,
    why: string,
    sent?: Record<string, unknown>,
  ): ToolAllow | ToolDeny {
    const run = this.#runInput(toolUseId, tool, input);
    if (run === undefined) return deny(NO_PROCESS);
    const model = sent ?? input;
    this.#passed.set(toolUseId, {
      hash: actionHash({ tool, input: run }),
      ...(run !== model ? { alt: actionHash({ tool, input: model }) } : {}),
      input: run,
      model,
    });
    if (run === model) return allow(run, why);
    return allow(run, sent ? `${why}; Bash timeout capped` : why, true);
  }

  #asWritten(ran: ToolRan): ToolRan {
    if (ran.name === "Bash") {
      const passed = this.#passed.get(ran.id);
      if (passed) return { ...ran, input: passed.model };
    }
    const input = ran.input as Record<string, unknown> | undefined;
    if (ran.name !== "Bash" || typeof input?.command !== "string") return ran;
    const command = withoutTmpdir(input.command, this.#o.risk().tmpdir);
    return command === input.command ? ran : { ...ran, input: { ...input, command } };
  }

  /**
   * The coding session's repo memory folder now, or undefined (clean writers step 4: a marked session's is its
   * held copy).
   */
  #memoryDir(): string | undefined {
    const d = this.#o.repoMemoryDir;
    return typeof d === "function" ? d() : d;
  }

  /**
   * The target of a `Write` or `Edit` that names a path inside the coding session's repo memory folder (as
   * named, after `..` is resolved), or undefined. Such a write skips only the classifier, whose floor covers
   * FUSHI's home where that folder lives; `#memoryWrite` checks it like any other write.
   */
  #repoMemoryWrite(tool: string, input: Record<string, unknown>): string | undefined {
    const dir = this.#memoryDir();
    if (!dir || (tool !== "Write" && tool !== "Edit")) return undefined;
    const p = input.file_path;
    if (typeof p !== "string" || !p.startsWith("/")) return undefined;
    const abs = resolve(p);
    return inside(abs, resolve(dir)) && abs !== resolve(dir) ? abs : undefined;
  }

  /**
   * A repo-memory write (safeguards §3): its real path must still be inside the memory folder's real path
   * (a symlink in it can't point elsewhere), it must not touch a never-writable place, and the sandbox's
   * own lists must allow it. Then it passes; the turn's end diffs the folder (T12 G6).
   */
  #memoryWrite(
    toolUseId: string,
    tool: string,
    input: Record<string, unknown>,
    target: string,
    memoryDir: string,
    changed: Record<string, unknown> | undefined,
    who: Record<string, string>,
  ): ToolAllow | ToolDeny {
    const files = this.#files();
    const real = realPathOf(target, files?.realpath);
    const dir = realPathOf(memoryDir, files?.realpath);
    if (linkBelow(target, resolve(memoryDir))) {
      this.#audit("guard.memory", "deny", "a link in the repo memory folder", { tool, ...who });
      return deny(`${target} goes through a link: write your memory notes as plain files in the folder.`);
    }
    if (!inside(real, dir) || real === dir) {
      this.#audit("guard.memory", "deny", "resolves outside the repo memory folder", { tool, ...who });
      return deny(`${target} resolves outside your repo memory folder: write your memory notes there only.`);
    }
    const never = this.#neverWritable([{ path: target, verb: tool === "Write" ? "overwrite" : "edit" }]);
    if (never !== undefined) {
      this.#audit("guard.never_writable", "deny", never.why, { tool, path: never.path, ...who });
      return deny(neverWritableReason(never.path, never.why));
    }
    const outside = files ? fileScopeViolation(files, tool, input) : undefined;
    if (outside !== undefined) {
      this.#audit("guard.files", "deny", outside, { tool, ...who });
      return deny(outside);
    }
    return this.#pass(toolUseId, tool, input, "repo memory", changed);
  }

  #audit(kind: string, decision: string, reason: string, refs: Record<string, unknown>): void {
    this.#o.audit.write({ actor: this.#o.session.sessionId, kind, decision, reason, refs });
  }
}
