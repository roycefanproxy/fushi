// The session manager's tool handlers (manager.ts): what a session's FUSHI tools do that needs only its
// `Live`, its row and the options: typed-tool calls (the Gate, the runner, the Recorder's tap), a tool
// result's reads and outside-content marks, the topic tools, `ask_owner` and `brief`, `session_note`, a
// `post_to_group` target, the owner's turn as memory checks it, and the built-ins a profile gets. Each takes
// the manager's options as the narrow slice below.
import { homedir } from "node:os";
import type { AskFrom, AskResult } from "../approvals/desk.ts";
import type { Denial } from "../manifests/denials.ts";
import { type RunRecord, type RunSignals, runTool, type ToolResult } from "../manifests/run.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { cutAt, visibleName } from "../packs/card.ts";
import { getSession, type SessionProfile, type SessionRow, updateSession } from "../registry/index.ts";
import { READ_TOOLS, responseText, type SessionReads } from "../replychecks/reads.ts";
import type { TopicToolCtx } from "../topics/linker.ts";
import { ownerTypedWords } from "../writers/inputs.ts";
import { summaryOf } from "./manager-helpers.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import type { OwnerTurn } from "./memory.ts";
import { inGroup, offers, type ProfileDef, type ProfileMark, profileDef } from "./profile-registry.ts";
import { outflowRefusal } from "./ruleoftwo.ts";
import { markCarried, markOf } from "./taint.ts";
import type { SessionTopicTools } from "./tools.ts";

/** What the tool handlers read of the manager's options. */
export type ToolOptions = Pick<
  SessionManagerOptions,
  | "db"
  | "hub"
  | "audit"
  | "paths"
  | "repos"
  | "secrets"
  | "baseEnv"
  | "sessionEnv"
  | "runTool"
  | "aliases"
  | "gate"
  | "reachability"
  | "toolHealth"
  | "recorder"
  | "userLevel"
  | "userLevelTools"
  | "groups"
  | "topics"
  | "builtinTools"
  | "brew"
  | "workspace"
  | "log"
>;

/**
 * The built-ins a session gets for its profile and mark (the tainted owner's have no web, safeguards §4):
 * the option's list, never wider than the definition's own.
 */
export function builtinsFor(o: ToolOptions, profile: SessionProfile, mark: ProfileMark): readonly string[] {
  const own = profileDef(profile, mark).tools.builtin;
  const narrowed = o.builtinTools?.(profile);
  return narrowed ? own.filter((t) => narrowed.includes(t)) : own;
}

/**
 * The repos a session's code tools read: every one for `all` and `own` (a coding session's code tools read
 * every registered repo, as before the registry), those open to groups for `groupRead`, none for a value
 * this doesn't know.
 */
function codeToolRepos<R extends { groupRead?: boolean }>(
  repos: readonly R[],
  reach: ProfileDef["repos"],
): R[] {
  switch (reach) {
    case "all":
    case "own":
      return [...repos];
    case "groupRead":
      return repos.filter((r) => r.groupRead);
    default: {
      const _unknown: never = reach;
      return [];
    }
  }
}

/** The chat a `post_to_group` names (an ID or a name), as the reply path resolves it. */
export function postTarget(o: ToolOptions, group: string): string | undefined {
  const groups = o.groups?.() ?? [];
  const want = group.trim();
  return (
    groups.find((g) => g.chatId === want) ??
    groups.find((g) => g.name !== undefined && g.name.toLowerCase() === want.toLowerCase())
  )?.chatId;
}

/** The topic tools bound to this session: who calls, the owner's own message, the turn's group checks. */
export function topicTools(o: ToolOptions, live: () => Live, row: SessionRow): SessionTopicTools {
  const topics = o.topics as NonNullable<SessionManagerOptions["topics"]>;
  const ctx = (): TopicToolCtx => {
    const l = live();
    const t = ownerTurn(l, row);
    const out = l.turn?.out;
    return {
      sessionId: row.sessionId,
      chatId: row.chatId,
      episodeId: row.episodeId,
      profile: row.profile,
      ownerInDm: t.ownerInDm,
      text: t.text,
      outside: l.integrity.outside,
      outsideRefusal: outflowRefusal(l.integrity.sources[0]),
      mark: markOf(l),
      ...(out
        ? {
            checkGroupSafe: (text: string) => {
              const c = out.checkGroupSafe(text);
              return c.ok ? { ok: true as const } : { ok: false as const, reason: c.reason };
            },
            turn: out,
          }
        : {}),
    };
  };
  const tools: SessionTopicTools = {
    read: (a) => {
      const r = topics.read(ctx(), a);
      // Safeguards §4: the titles and entries it shows that FUSHI can't vouch for mark the session first.
      if (r.ok && r.marks && r.marks.length > 0) markCarried(o, live(), r.marks);
      return r.ok ? { ok: true, text: r.text } : r;
    },
    add: (a) => {
      const c = ctx();
      const r = topics.add(c, a);
      if (!r.ok) {
        // A marked owner session's group-safe entry: the turn ends with fushid's line about `/fushi send`.
        if (profileDef(c.profile).topics.promote && a.class === "group_safe" && c.outside && c.ownerInDm)
          live().turn?.out.refusedOutflow();
        return r;
      }
      // Safeguards §2.4: a clean owner session's group-safe entry goes with no card; one DM line reports it.
      if (profileDef(row.profile).topics.promote && a.class === "group_safe") {
        const t = topics.topicOf({ episodeId: row.episodeId });
        const what = (a.text ?? a.status ?? a.kind).replace(/\s+/g, " ").trim();
        if (t)
          void live()
            .turn?.out.line(
              `Added to ${t.topicId} for its groups: "${what.length > 300 ? `${what.slice(0, 299)}…` : what}"`,
            )
            .catch(() => undefined);
      }
      return { ok: true, text: r.text };
    },
    suggestTopic: async (a) => {
      const r = await topics.suggestTopic(ctx(), a);
      return r.ok ? { ok: true, text: r.text } : r;
    },
  };
  if (offers(row.profile, "suggest_topic_link"))
    tools.suggestLink = async (a) => {
      const r = await topics.suggestLink(ctx(), a);
      return r.ok ? { ok: true, text: r.text } : r;
    };
  // `topics_list`, `topic_link`, `topic_unlink` and `topic_relate` come together: the owner's own tools.
  if (offers(row.profile, "topics_list")) {
    const plain = (r: ReturnType<typeof topics.list>) => (r.ok ? { ok: true as const, text: r.text } : r);
    // Safeguards §4: the titles and labels they show mark the session first.
    const marked = (r: ReturnType<typeof topics.list>) => {
      if (r.ok && r.marks && r.marks.length > 0) markCarried(o, live(), r.marks);
      return plain(r);
    };
    tools.list = (a) => marked(topics.list(ctx(), a));
    tools.link = (a) => marked(topics.link(ctx(), a));
    tools.unlink = (a) => plain(topics.unlink(ctx(), a));
    tools.relate = (a) => plain(topics.relate(ctx(), a));
  }
  return tools;
}

/**
 * What a session hears when `config_request`, `pack_request` or `skills_request` fails in a way fushid
 * didn't expect: fixed words. Each keeps a session clean, and an error's message can name a file or quote a
 * pack source's or a skills source's text, so it goes to fushid's log and the audit instead (`requestFailed`).
 */
export const REQUEST_FAILED =
  "FUSHI hit an unexpected error with this request. Its message stays out of this conversation (it can name a file or quote a pack's or a source's text): the owner can read it in fushid's log at the terminal. Whether an approved change was made isn't known here, so ask the owner before asking again";

/** A request tool's unexpected failure: the error to fushid's log and the audit, fixed words to the session. */
export function requestFailed(
  o: Pick<SessionManagerOptions, "audit" | "log">,
  live: Live,
  kind: "config.request" | "pack.request" | "skills.request",
  err: unknown,
): { ok: false; reason: string } {
  const message = err instanceof Error ? err.message : String(err);
  o.log?.(`${kind}: failed (${live.sessionId}): ${cutAt(visibleName(message), 2000)}`);
  o.audit.write({ actor: live.sessionId, kind, decision: "error", reason: cutAt(message, 500) });
  return { ok: false, reason: REQUEST_FAILED };
}

/** One of fushid's tools threw: the error to fushid's log (written out) and the audit, never the session. */
export function toolFailed(
  o: Pick<SessionManagerOptions, "audit" | "log">,
  live: Live,
  tool: string,
  err: unknown,
): void {
  const message = err instanceof Error ? err.message : String(err);
  o.log?.(`tool ${tool}: failed (${live.sessionId}): ${cutAt(visibleName(message), 2000)}`);
  o.audit.write({
    actor: live.sessionId,
    kind: "tool.error",
    decision: "error",
    reason: cutAt(message, 500),
    refs: { tool },
  });
}

/**
 * The running turn as persona memory's `forget`, `undo` and `tidy` check it: the owner's own instruction
 * is the reply path's `ownerInstruction` (the last message is the verified owner's, not an alert), in a DM.
 */
export function ownerTurn(live: Live, row: SessionRow): OwnerTurn {
  const last = live.turn?.messages.at(-1);
  return {
    sessionId: row.sessionId,
    chatId: row.chatId,
    outside: live.integrity.outside,
    mark: markOf(live),
    ownerInDm: live.turn?.out.info.ownerInstruction === true && last?.chatKind === "dm",
    text: last?.text ?? "",
    ...(last?.mentions ? { mentions: last.mentions } : {}),
  };
}

/**
 * `session_note`: the session card's facts in its row, and `now`, the turn's status line on its progress
 * card (owner decision 2026-11-17: status without a notification). `now` is checked first like a DM reply
 * plus known secrets (`TurnOut.checkNow`); a blocked one refuses the whole call and records nothing.
 */
export function sessionNote(
  o: ToolOptions,
  live: Live,
  a: { task?: string; deployedCommit?: string; label?: string; now?: string },
): { ok: true; note?: string } | { ok: false; reason: string } {
  const t = live.turn;
  const now = a.now?.replace(/\s+/g, " ").trim();
  if (now !== undefined && now !== "" && t) {
    const c = t.out.checkNow(now);
    if (!c.ok) return { ok: false, reason: `\`now\` blocked (${c.check}): ${c.reason}` };
  }
  if (now !== undefined && t) {
    if (now === "") delete t.now;
    else t.now = now;
    t.progress?.headline(now);
  }
  o.hub.transaction((emit) => {
    const after = updateSession(o.db, live.sessionId, {
      ...(a.task !== undefined ? { task: a.task } : {}),
      ...(a.deployedCommit !== undefined ? { deployedCommit: a.deployedCommit } : {}),
      ...(a.label !== undefined ? { label: a.label } : {}),
    });
    if (a.label !== undefined) emit("session.updated", { session: summaryOf(after) });
  });
  if (now === undefined) return { ok: true };
  if (!t) return { ok: true, note: "noted on the session card; `now` shows only while a turn runs" };
  return {
    ok: true,
    note: now === "" ? "noted; `now` cleared" : "noted; `now` shows on your progress card (no notification)",
  };
}

/** A group session's `ask_owner` or `brief`: who asked and from which message, then the desk's approval. */
export function groupAsk(
  o: ToolOptions,
  live: Live,
  row: SessionRow,
  ask: (from: AskFrom) => AskResult | undefined,
): AskResult {
  const last = live.turn?.messages.at(-1);
  const from: AskFrom = {
    sessionId: row.sessionId,
    chatId: row.chatId,
    ...(last?.sender ? { requestedBy: last.sender } : {}),
    ...(last?.messageId ? { messageId: last.messageId } : {}),
    outside: live.integrity.outside,
  };
  const r = ask(from) ?? { ok: false as const, reason: "approvals are not available" };
  o.audit.write({
    actor: row.sessionId,
    kind: "session.group_ask",
    decision: r.ok ? "asked" : "refused",
    ...(r.ok ? {} : { reason: r.reason }),
    refs: r.ok ? { approvalId: r.approvalId } : {},
  });
  return r;
}

/**
 * An owner session's `brief` (clean writers step 3): a suggestion that FUSHI's brief writer writes into a
 * brief from the owner's own typed words in this turn (`ownerTypedWords`); the call waits for it. Audited as
 * a group's ask is.
 */
export async function ownerBriefAsk(
  o: ToolOptions,
  live: Live,
  row: SessionRow,
  ask: (
    from: AskFrom,
    owner: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<AskResult> | undefined,
): Promise<AskResult> {
  const t = live.turn;
  const last = t?.messages.at(-1);
  const from: AskFrom = {
    sessionId: row.sessionId,
    chatId: row.chatId,
    ...(last?.sender ? { requestedBy: last.sender } : {}),
    ...(last?.messageId ? { messageId: last.messageId } : {}),
    outside: live.integrity.outside,
  };
  const owner = ownerTypedWords(t?.messages ?? []);
  if (owner.length > 0) t?.progress?.headline("FUSHI's brief writer is writing the brief");
  const r = (await ask(from, owner, t?.tools.signal)) ?? {
    ok: false as const,
    reason: "approvals are not available",
  };
  o.audit.write({
    actor: row.sessionId,
    kind: "session.group_ask",
    decision: r.ok ? (r.suggested ? "suggested" : "asked") : "refused",
    ...(r.ok ? {} : { reason: r.reason.slice(0, 300) }),
    refs: r.ok ? { approvalId: r.approvalId } : {},
  });
  return r;
}

export async function runManifest(
  o: ToolOptions,
  live: Live,
  spec: ToolSpec,
  args: unknown,
): Promise<ToolResult> {
  // The chat may have lost user-level data since the session started (a resolved incident, the owner).
  // Any value but `allowed` checks the chat again.
  if (profileDef(live.profile).userLevel !== "allowed" && spec.dataClass === "user-level") {
    const chatId = getSession(o.db, live.sessionId)?.chatId;
    if (!chatId || (o.userLevelTools ?? o.userLevel)?.(chatId) !== true) {
      const reason =
        "this tool isn't available in this chat now (FUSHI isn't allowed here, or members from outside your organisation are)";
      o.audit.write({
        actor: live.sessionId,
        kind: "tool.call",
        decision: "refused",
        reason: "user-level-off",
        refs: { tool: spec.name, dataClass: spec.dataClass },
      });
      return {
        tool: spec.name,
        dataClass: spec.dataClass,
        outcome: "refused",
        text: "",
        truncated: false,
        exitCode: null,
        timedOut: false,
        reason,
      };
    }
  }
  const signal = live.turn?.tools.signal ?? AbortSignal.abort();
  const record = recordTap(o, live, spec);
  live.runningTools++;
  try {
    const gate = o.gate ? await o.gate(spec, args) : { ok: true as const };
    if (!gate.ok) {
      o.audit.write({
        actor: live.sessionId,
        kind: "tool.call",
        decision: "refused",
        reason: "gate",
        refs: { tool: spec.name, dataClass: spec.dataClass },
      });
      return {
        tool: spec.name,
        dataClass: spec.dataClass,
        outcome: "refused",
        text: "",
        truncated: false,
        exitCode: null,
        timedOut: false,
        reason: gate.reason,
      };
    }
    let signals: RunSignals | undefined;
    // A group session's code tools read only the repos open to groups (`groupRead`, workspace.md §5).
    const repos = { repos: codeToolRepos(o.repos(), profileDef(live.profile).repos) };
    // A tool FUSHI can't otherwise diagnose gets a log reader of its own around this call, attached before
    // the call starts and stopped with it (`toolHealth.captureCalls`); one that didn't attach in time
    // holds nothing up: the call runs without it.
    const watch = o.toolHealth ? await o.toolHealth.watchCall(spec, signal) : undefined;
    let ran: ToolResult;
    let captured: Denial[] | undefined;
    // Call-time provenance, recorded in both the `tool.call` audit row and tool health so later marking
    // (`whenMarked: keep`) never confuses whether this call ran clean or after reading outside content.
    const origin = { kind: live.job ? "job" : live.profile, outside: live.integrity.outside } as const;
    try {
      ran = await (o.runTool ?? runTool)(spec, args, {
        repos,
        // FUSHI's runtime home as fushid has it: no call reads, runs from or writes in it.
        homes: { home: homedir(), fushiHome: o.paths.home },
        // The owner's PATH, as an owner session gets it: no call writes in its folders.
        ownerPath: o.sessionEnv?.("owner", { outside: false })?.env.PATH,
        ...(o.log ? { log: o.log } : {}),
        secrets: o.secrets(),
        audit: o.audit,
        actor: live.sessionId,
        origin,
        signal,
        ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
        ...(o.aliases ? { aliases: o.aliases } : {}),
        ...(record ? { record } : {}),
        ...(o.reachability ? { reachability: o.reachability } : {}),
        signals: (s) => {
          signals = s;
        },
        ...(watch ? { tagged: (n: string) => watch.tagged(n) } : {}),
      });
      captured = watch ? await watch.finish(ran.outcome) : undefined;
    } finally {
      watch?.close();
    }
    // Tool health: a failure that FUSHI's own signals put down to its setup gets FUSHI's words, never the
    // tool's (its advice could be to weaken the owner's login storage). An owner session's text names the
    // cause and the pack fix; a group's or a job run's only says the owner was told.
    const r = o.toolHealth
      ? await o.toolHealth.afterCall(
          spec,
          args,
          ran,
          signals,
          {
            owner: live.profile === "owner" && !live.job,
            signal,
            // A re-run of this call reads no repo the call couldn't.
            repos,
            // Only this session may have FUSHI re-run its call.
            sessionId: live.sessionId,
            // Where the call came from, for `/fushi fix`'s card (in fushid's memory only).
            origin,
          },
          captured,
        )
      : ran;
    // Safeguards §2.5 (owner decision 2026-12-14): the URLs a successful call opened and the links its output
    // declares are links the conversation knows (src/core/manifests/links.ts).
    if (r.outcome === "ok" && r.exitCode === 0 && r.links) {
      if (r.links.opened.length > 0) live.know?.(r.links.opened, "opened");
      if (r.links.created.length > 0) live.know?.(r.links.created, "created");
    }
    // The Gate's note never reaches a recording: the Recorder saw the result before it.
    return gate.note ? { ...r, note: r.note ? `${gate.note} ${r.note}` : gate.note } : r;
  } finally {
    live.runningTools--;
  }
}

/** T17: the Recorder's hook for this call; a failure here never stops the call. */
export function recordTap(o: ToolOptions, live: Live, spec: ToolSpec): ((r: RunRecord) => void) | undefined {
  const recorder = o.recorder;
  if (!recorder || !live.turn) return undefined;
  try {
    const row = getSession(o.db, live.sessionId);
    if (!row) return undefined;
    const first = live.turn.messages[0];
    const chatKind =
      first?.chatKind === "dm" || (!first && !inGroup(profileDef(row.profile)))
        ? "dm"
        : (first?.groupKind ?? "team");
    return recorder.tap(spec, {
      sessionId: row.sessionId,
      episodeId: row.episodeId,
      profile: row.profile,
      chatKind,
      ...(row.dial ? { dial: row.dial } : {}),
      turn: live.turn,
    });
  } catch (err) {
    o.log?.(`session ${live.sessionId}: no recording of ${spec.name}: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * PostToolUse: what the session read, for T9's overlap check: file and code output, subagents' included.
 * The outside-content mark is set before this, by the guard's `mark` hook (./taint.ts `toolMark`).
 */
export function toolResult(
  reads: SessionReads,
  live: Live,
  tool: string,
  failed = false,
  response?: unknown,
): void {
  if (
    !failed &&
    response !== undefined &&
    (READ_TOOLS.has(tool) || live.server.manifestTools.get(tool)?.dataClass === "code")
  )
    reads.add(live.sessionId, responseText(response));
}
