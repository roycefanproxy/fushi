// The session manager's live-state builders (manager.ts `#makeLive`): a session's FUSHI tools, its guard and
// its fresh `Live`. The tools and the guard's hooks are bound to the session through `live`, read when they
// are called (the session's `Live` is made after them). They read the manager's options, the owner's home
// folder, its live sessions and its reads (`LiveBuild`), and call back into the manager for a few things
// only (`ManagerCalls`).
//
// Safeguards §4 step 4: the session's mark rises mid-session, and for a profile with a tainted variant (the
// owner) it picks narrower built-ins, grants and network. So nothing here captures the definition's
// variant fields once: the guard reads them per call from `live().integrity.outside` (`defNow`), and the
// fushid tools read only the fields every variant shares (`ProfileBase`, by type: a variant can't change
// `tools.fushi`, so the server built once serves every variant).
import { realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { AskOwnerInput } from "../approvals/desk.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { riskyCallCard } from "../packs/call-card.ts";
import { ranRule, toolTaint } from "../packs/taint.ts";
import {
  anyFactMark,
  cleanCommitsOfWorktree,
  factMark,
  getSession,
  nextTranscriptSeq,
  personMark,
  recordCleanCommit,
  type SessionRow,
  worktreeOfSession,
} from "../registry/index.ts";
import type { PostRequest } from "../replychecks/fields.ts";
import type { ReplyOutcome, ReplyRequest } from "../replychecks/path.ts";
import type { SessionReads } from "../replychecks/reads.ts";
import { CLEAN } from "../risk/outside.ts";
import { type FileStamp, pathTrust, type TrustedPlaces } from "../risk/trust.ts";
import type { StickerUpdateInput } from "../stickers/update.ts";
import {
  type CheckEntry,
  executeRepoCheck,
  isForbiddenWorktreeSegment,
  platformCheckRunner,
} from "../workspace/checks.ts";
import {
  type ChangedFile,
  commitWorktree,
  type GitToolRunner,
  type GitToolSandbox,
  hashWorktreeFiles,
  platformGitToolRunner,
  repoStatusWorktree,
  snapshotWorktreeDirty,
} from "../workspace/repo-tools.ts";
import type { PushReviewPart } from "../workspace/starter.ts";
import { FETCH_ERROR_SHOWN, type WorkspaceScope } from "../workspace/workspace.ts";
import { expandPaths, type FileScope } from "./fspaths.ts";
import { groupPostHold, postsOnCardFor } from "./group-post.ts";
import { GROUP_NAMES, groupsListing } from "./groups.ts";
import type { Guard, GuardOptions, PublishHold } from "./guard.ts";
import { chatHistory, sendImage, viewImage } from "./manager-chat.ts";
import { CONFIG_REQUEST, configKey, configPinned, configRefusal, configRequest } from "./manager-config.ts";
import {
  bashLimit,
  checkSandboxHosts,
  fsInput,
  markNow,
  processEnv,
  sessionDirs,
  sessionHosts,
  trustedFolders,
  writeGrantsOf,
} from "./manager-env.ts";
import { postKey } from "./manager-helpers.ts";
import { PACK_REQUEST, packKey, packPinned, packRefusal, packRequest } from "./manager-packs.ts";
import {
  type InstallContext,
  requestKey,
  WORKSPACE_REQUEST,
  workspaceHold,
  workspaceRefusal,
  workspaceRequest,
} from "./manager-requests.ts";
import { cleanCard, questionKey, research, researchState } from "./manager-research.ts";
import {
  CHECK_FAILED,
  SKILLS_REQUEST,
  skillsKey,
  skillsList,
  skillsPinned,
  skillsRefusal,
  skillsRequest,
} from "./manager-skills.ts";
import {
  builtinsFor,
  groupAsk,
  ownerBriefAsk,
  ownerTurn,
  postTarget,
  runManifest,
  sessionNote,
  toolFailed,
  toolResult,
  topicTools,
} from "./manager-tools.ts";
import {
  type CodingHooks,
  type JobRunSpec,
  type Live,
  RESTARTED_NOTE,
  type ScheduleContext,
  type SessionManagerOptions,
} from "./manager-types.ts";
import {
  cleanFetchesTyped,
  hasChat,
  hasVariant,
  type KeepSpec,
  keepWhenMarked,
  offers,
  othersAsk,
  outflowsMayClose,
  outflowsRefused,
  type ProfileDef,
  type ProfileMark,
  profileDef,
  variantKey,
  writtenQuestions,
} from "./profile-registry.ts";
import {
  bashTmpdir,
  type CodingPlace,
  codingReads,
  mcpName,
  memoryPlace,
  profileAgents,
  sandboxFilesystem,
  secretReadDenies,
} from "./profiles.ts";
import {
  approvePublish,
  draftMrHold,
  type MrContext,
  NOT_APPROVED,
  publishCardNeeded,
  publishLead,
  publishNeedsCard,
  publishTool,
  pushHold,
  REVIEW_CLEAN_LINE,
  type ReviewShown,
  takeApproved,
  updateMrHold,
} from "./publish.ts";
import { grantsPaused, outflowRefusal, restartRefusal, taintedRefusal, typedUrls } from "./ruleoftwo.ts";
import { markCarried, markRead, ownTranscriptDir, toolMark } from "./taint.ts";
import type { FushiServer, FushiToolsOptions } from "./tools.ts";

/** The session's mark now, as the definition lookup takes it (with the owner's `keep`, `markNow`). */
const markOf = (live: Live): ProfileMark => markNow(live);

/**
 * A project install's checks for this session: the folders the owner granted it (read at each call) and the
 * owner's home. Read as granted whatever the mark: the install runs outside the sandbox, by fushid, on the
 * owner's tap, its card warning of the mark (safeguards §2.7). It isn't one of the four places a tainted
 * session's grants are paused in (the sandbox, the risk check's workspace, the guard's file scope, the
 * grant apply), and an install's own output marks the session before it runs.
 */
function installContext(build: LiveBuild, row: SessionRow): InstallContext {
  return {
    grants: () => writeGrantsOf(build.o, row.profile, { outside: false }, row.sessionId).grants ?? [],
    home: build.home,
  };
}

/** What the builders read of the manager. */
export interface LiveBuild {
  o: SessionManagerOptions;
  home: string;
  lives: ReadonlyMap<string, Live>;
  reads: SessionReads;
}

/** The manager's own calls the builders' tools and hooks make. */
export interface ManagerCalls {
  reply(live: Live, args: ReplyRequest): Promise<ReplyOutcome>;
  scheduleCtx(live: Live, row: SessionRow): ScheduleContext;
  setTurn(live: Live, turn: "thinking" | "waiting_approval"): void;
  card(sessionId: string): string;
  /** The session's sandbox takes its write grants now; false when only its next process will. */
  applyWriteScope(live: Live): Promise<boolean>;
  /**
   * Safeguards §4 step 4: whether the session is between its mark and its process's restart (marked, its
   * process opened clean, its profile with a tainted variant): every call is denied then.
   */
  inWindow(live: Live): boolean;
  /** A call was denied between the mark and the restart: the restart goes ahead now. */
  restartAtMark(live: Live): void;
  /** A call ran (its after-tool mark is in): between the mark and the restart, the sandbox narrows live. */
  afterCall(live: Live): void;
}

/** The FUSHI tools' wiring for one session (`buildFushiServer`'s options), its tools bound to the session. */
export function fushiToolsFor(
  build: LiveBuild,
  calls: ManagerCalls,
  live: () => Live,
  row: SessionRow,
  coding: CodingPlace | undefined,
  job: JobRunSpec | undefined,
): FushiToolsOptions {
  const o = build.o;
  const sched = o.scheduling;
  const profile = row.profile;
  const def = profileDef(profile);
  // Each implementation is wired only for a profile the registry offers the tool (./profile-registry.ts);
  // the server then serves only the profile's own tools (./tools.ts `buildFushiServer`).
  const has = (tool: string) => offers(profile, tool);
  // Skills and packs: the manifest tools whose `profiles` name the profile's key; a `user-level` one, for a
  // profile that takes it per chat (a group), only while its chat allows user-level tools (owner decision
  // 2026-12-18: any allowed group without outside members; what replies may show is decided apart).
  const manifest = (o.manifest?.() ?? []).filter(
    (t) =>
      t.profiles.includes(def.keys.manifest) &&
      (t.dataClass !== "user-level" ||
        def.userLevel === "allowed" ||
        (o.userLevelTools ?? o.userLevel)?.(row.chatId) === true),
  );
  // Safeguards §4: the owner's taint per pack tool (`sessions.taint`, read at start), for this profile.
  const taintTools = o.persona.sessions.taint?.tools;
  const taintOf = (spec: ToolSpec) => toolTaint(taintTools, o.packOf?.(spec.name), spec, profile);
  // Owner decision 2026-12-14: under the owner's `sessions.ownerDm.whenMarked: keep` every post of this DM
  // session goes to the owner on a card (./group-post.ts).
  const postsOnCard = postsOnCardFor(o, row, job);
  return {
    profile,
    toolFailed: (tool, err) => toolFailed(o, live(), tool, err),
    ...(o.packOf ? { packOf: o.packOf } : {}),
    ...(taintTools ? { taintOf } : {}),
    reply: (a) => calls.reply(live(), a),
    // The groups FUSHI is in, from its own records (owner decision 2026-12-14). An allowed group's name is
    // its members' words (owner decision 2026-12-15): a list that shows one marks the session before it
    // returns.
    ...(has("groups_list") && o.groupList
      ? {
          groupsList: () => {
            const list = groupsListing((o.groupList as NonNullable<typeof o.groupList>)(), postsOnCard);
            if (list.names) markCarried(o, live(), [GROUP_NAMES]);
            return list.text;
          },
        }
      : {}),
    ...(postsOnCard ? { postOnCard: true } : {}),
    ...(has("post_to_group")
      ? {
          post: (a: PostRequest) => {
            const l = live();
            if (!l.turn) return Promise.resolve({ ok: false as const, reason: "no turn is running" });
            // Owner decision 2026-12-14: a kept DM session's post runs only as the card the owner tapped
            // showed it (the guard pinned it), once, and is sent exactly so.
            if (postsOnCard) {
              if (!l.approvedPosts?.delete(postKey(a))) {
                o.audit.write({
                  actor: row.sessionId,
                  kind: "reply.blocked",
                  decision: "refused",
                  reason: "post-card",
                  refs: { chatId: row.chatId },
                });
                return Promise.resolve({
                  ok: false as const,
                  reason: "a post to a group goes to the owner on a card first; it posts only on their tap",
                });
              }
              return l.turn.out.postApproved(a);
            }
            // T14: a post from a session that read owner-only or restricted knowledge needs the owner's
            // approval of this exact call (the guard held it). Every other post goes with no card (the Rule
            // of Two, safeguards §2.4): the reply path refuses it from a tainted session.
            const target = postTarget(o, a.group);
            const why = target ? o.knowledge?.postApproval(row.sessionId, target) : undefined;
            if (why !== undefined) {
              const key = postKey(a);
              if (!l.approvedPosts?.delete(key)) {
                o.audit.write({
                  actor: row.sessionId,
                  kind: "reply.blocked",
                  decision: "refused",
                  reason: "post-approval",
                  refs: { chatId: target },
                });
                return Promise.resolve({
                  ok: false as const,
                  reason: `this post needs the owner's approval (${why})`,
                });
              }
            }
            return l.turn.out.post(a);
          },
        }
      : {}),
    // The persona's memory, people notes and stickers: each implementation for a profile offered its tool.
    ...(has("remember")
      ? {
          remember: (a) => {
            const r = o.memory.remember(a, {
              sessionId: row.sessionId,
              chatId: row.chatId,
              outside: live().integrity.outside,
            });
            // T14 Q7: what a marked session writes carries its marks.
            if (r.ok) o.knowledge?.carry(row.sessionId, `fact:persona/${r.factId}`);
            return r;
          },
        }
      : {}),
    ...(has("recall")
      ? {
          recall: (q: string | undefined) => {
            const facts = o.memory.recall(q);
            for (const f of facts) o.knowledge?.readCarried(row.sessionId, `fact:persona/${f.factId}`);
            // Safeguards §4: a fact a marked session wrote marks the reader, before it reads it.
            markCarried(
              o,
              live(),
              facts.map((f) => factMark(o.db, "persona", f.factId)),
            );
            return facts;
          },
        }
      : {}),
    // `remember` with a person target (T18).
    ...(has("remember") && o.people
      ? {
          rememberPerson: async (a: { person: string; role?: string; team?: string; text?: string }) => {
            const r = (await o.people?.rememberPerson(a, ownerTurn(live(), row))) ?? {
              ok: false as const,
              reason: "people notes aren't available",
            };
            if (r.ok && "personId" in r && r.personId) {
              o.knowledge?.carry(row.sessionId, `person:${r.personId}`);
              // The answer shows the person's record: what a marked session wrote marks the reader.
              markCarried(o, live(), [personMark(o.db, r.personId)]);
            }
            return r;
          },
        }
      : {}),
    ...(has("person_info") && o.people
      ? {
          personInfo: (q: string | undefined) =>
            o.people?.ownerInfo(q, (ids) => {
              for (const id of ids) o.knowledge?.readCarried(row.sessionId, `person:${id}`);
              // Safeguards §4: notes a marked session wrote mark the reader, before it reads them.
              markCarried(
                o,
                live(),
                ids.map((id) => personMark(o.db, id)),
              );
            }) ?? "",
        }
      : {}),
    // Safeguards §4: each shows facts' text; a fact a marked session wrote marks the reader first.
    ...(has("forget")
      ? {
          forget: (which: string | undefined) => {
            const r = o.memory.forgetEntry(which, ownerTurn(live(), row));
            if (r.ok) markCarried(o, live(), [factMark(o.db, "persona", r.fact.factId)]);
            else if (r.candidates?.length) markCarried(o, live(), [anyFactMark(o.db)]);
            return r;
          },
        }
      : {}),
    ...(has("undo")
      ? {
          undo: (change: string | undefined) => {
            const r = o.memory.undo(change, ownerTurn(live(), row));
            if (r.ok) markCarried(o, live(), [anyFactMark(o.db)]);
            return r;
          },
        }
      : {}),
    ...(has("tidy")
      ? {
          tidy: (changes: Parameters<NonNullable<FushiToolsOptions["tidy"]>>[0]) => {
            const r = o.memory.tidy(changes, ownerTurn(live(), row));
            if (r.ok) markCarried(o, live(), [anyFactMark(o.db)]);
            return r;
          },
        }
      : {}),
    // `sticker_update`, and `undo` of a sticker change.
    ...(has("sticker_update") && o.stickerUpdates
      ? {
          stickerUpdate: (a: StickerUpdateInput) =>
            o.stickerUpdates?.update(a, ownerTurn(live(), row)) ??
            Promise.resolve({ ok: false as const, reason: "sticker changes aren't available" }),
          stickerUndo: (change: string | undefined) =>
            o.stickerUpdates?.undo(change, ownerTurn(live(), row)) ?? {
              ok: false as const,
              reason: "sticker changes aren't available",
            },
        }
      : {}),
    ...(has("who_is") && o.people
      ? {
          whoIs: (name: string) =>
            o.people?.whoIs(name, row.chatId, (id) => {
              // Safeguards §4: a role or team a marked session wrote marks the reader.
              markCarried(o, live(), [personMark(o.db, id)]);
              return o.knowledge ? !o.knowledge.carriedVisible(`person:${id}`, profile, row.chatId) : false;
            }) ?? Promise.resolve("people notes aren't available"),
        }
      : {}),
    // A chat's members ask the owner, and draft a brief, through the desk: each a card for the owner.
    ...(has("ask_owner") && o.groupAsks
      ? {
          askOwner: (a: AskOwnerInput) => groupAsk(o, live(), row, (from) => o.groupAsks?.askOwner(from, a)),
        }
      : {}),
    ...(has("brief") && othersAsk(def) && o.groupAsks
      ? { brief: (a: unknown) => groupAsk(o, live(), row, (from) => o.groupAsks?.brief(from, a)) }
      : {}),
    // 2026-11-18: an action fushid takes outside the sandbox; the guard holds it for the owner's tap.
    ...(has("workspace_request") && !job
      ? {
          workspaceRequest: (a: Record<string, unknown> & { action: string; command?: string | undefined }) =>
            workspaceRequest(o, live(), a, installContext(build, row), o.brew, o.packageTool),
        }
      : {}),
    // 2026-12-02: its skills, read; a change held for the owner's tap, or a source's update card.
    ...(o.skillRequests && !job
      ? {
          ...(has("skills_list")
            ? {
                skillsList: (a: {
                  view?: "status" | "available" | "show" | undefined;
                  source?: string | undefined;
                  skill?: string | undefined;
                }) => skillsList(o, a),
              }
            : {}),
          ...(has("skills_request")
            ? {
                skillsRequest: async (a: Record<string, unknown> & { action: string }) => {
                  const r = await skillsRequest(o, live(), a);
                  // FUSHI's own state, but a failed check's error line is git's, which may quote the remote.
                  if (a.action === "check" && r.ok && CHECK_FAILED.test(r.text))
                    markCarried(o, live(), ["a git error from a skills source's remote"]);
                  return r;
                },
              }
            : {}),
        }
      : {}),
    // 2026-12-03: its packs, from registered sources; an install held for the owner's tap.
    ...(o.packRequests && !job && has("pack_request")
      ? {
          packRequest: async (a: Record<string, unknown>) => {
            const r = await packRequest(o, live(), a);
            // `help` (owner review 2026-12-14): a program's help isn't always its vendor's fixed text, so it
            // marks as that tool's own result would, by the spec that ran and the owner's override for this
            // profile, before the model reads it, as a follow-up's check does.
            if (r.ok && r.read) {
              const name = mcpName(r.read.tool);
              const rule = ranRule(r.read, taintTools, profile);
              markRead(o, live(), { kind: "tool", tool: name }, { manifestTools: new Map([[name, rule]]) });
              return { ok: true as const, text: r.text };
            }
            return r;
          },
        }
      : {}),
    // 2026-12-03: its own config, read; a change held for the owner's tap.
    ...(o.configRequests && !job && has("config_request")
      ? { configRequest: async (a: Record<string, unknown>) => configRequest(o, live(), a) }
      : {}),
    // 2026-11-18: the workspace's live facts, scoped by profile, and a fetch of FUSHI's clone.
    ...(o.workspace
      ? {
          workspaceView: async () => {
            const text = await (o.workspace as NonNullable<typeof o.workspace>).view(workspaceScope(row));
            // FUSHI's own state, but a failed fetch's error line is git's, which may quote the remote.
            if (FETCH_ERROR_SHOWN.test(text)) markCarried(o, live(), ["a git error from a repo's remote"]);
            return text;
          },
          ...(has("workspace_fetch")
            ? {
                workspaceFetch: (a: { repo: string }) =>
                  (o.workspace as NonNullable<typeof o.workspace>).fetch(
                    a.repo,
                    workspaceScope(row),
                    row.sessionId,
                  ),
              }
            : {}),
        }
      : {}),
    // T12 G1: the owner's DM drafts a brief through the same desk path; the card still needs the tap.
    // Clean writers step 3: what it sends is a suggestion; FUSHI's brief writer writes the brief from the
    // owner's own typed words in this turn (the call waits), or the suggestion goes to the owner on a card.
    ...(has("brief") && !othersAsk(def) && o.groupAsks?.ownerBrief && !job
      ? {
          brief: (a: unknown) =>
            ownerBriefAsk(o, live(), row, (from, owner, signal) =>
              o.groupAsks?.ownerBrief?.(from, a, { owner, ...(signal ? { signal } : {}) }),
            ),
        }
      : {}),
    // Safeguards §2.3: a card for a session whose reads aren't restricted (`publishNeedsCard`); clean writers
    // step 4: and for a marked one, by its mark now (an approval is taken once, for its exact text and commit).
    ...(has("draft_mr") && o.coding
      ? {
          draftMr: (a: { title: string; description: string; draft?: boolean; tip?: string }) => {
            const approvalId = takeApproved(live(), "draft_mr", a);
            return approvalId !== undefined || !publishCardNeeded(coding, live().integrity.outside)
              ? (o.coding as CodingHooks)
                  .draftMr(
                    row.sessionId,
                    a,
                    live().turn?.tools.signal ?? new AbortController().signal,
                    approvalId,
                  )
                  .then((r) => publishAnswer(o, live(), r))
              : Promise.resolve({ ok: false, text: NOT_APPROVED });
          },
        }
      : {}),
    ...(has("update_mr") && o.coding?.updateMr
      ? {
          updateMr: (a: { title?: string; description?: string; draft?: boolean; tip?: string }) => {
            const approvalId = takeApproved(live(), "update_mr", a);
            return approvalId !== undefined || !publishCardNeeded(coding, live().integrity.outside)
              ? (
                  o.coding?.updateMr?.(
                    row.sessionId,
                    a,
                    live().turn?.tools.signal ?? new AbortController().signal,
                    approvalId,
                  ) ?? Promise.resolve({ ok: false, text: "fushid can't change this session's PR" })
                ).then((r) => publishAnswer(o, live(), r))
              : Promise.resolve({ ok: false, text: NOT_APPROVED });
          },
        }
      : {}),
    ...(has("push_branch") && o.coding?.pushBranch && coding?.layout === "clone"
      ? {
          pushBranch: async (a: {
            tip?: string | undefined;
            widen?: string[] | undefined;
            why?: string | undefined;
          }) => {
            // The owner's card pinned the commit and the globs a widening adds: only an approved call carries
            // them (clean writers step 3); fushid reviews every push itself, card or not (the starter).
            const approvalId = takeApproved(live(), "push_branch", a);
            if (
              approvalId === undefined &&
              (publishCardNeeded(coding, live().integrity.outside) || a.widen !== undefined)
            )
              return { ok: false, text: NOT_APPROVED };
            const turn = live().turn;
            const r = await (o.coding as Required<CodingHooks>).pushBranch(
              row.sessionId,
              turn?.tools.signal ?? new AbortController().signal,
              approvalId !== undefined
                ? {
                    tip: a.tip,
                    ...(a.widen ? { widen: a.widen } : {}),
                    ...(approvalId ? { approvalId } : {}),
                  }
                : undefined,
            );
            // The turn's summary names the push (owner decision 2026-11-17).
            if (turn) turn.push = r.ok ? "pushed" : "failed";
            return publishAnswer(o, live(), r);
          },
        }
      : {}),
    ...(has("request_setup") && o.coding?.requestSetup && coding?.layout === "clone"
      ? {
          requestSetup: () => (o.coding as Required<CodingHooks>).requestSetup(row.sessionId),
        }
      : {}),
    ...(has("run_checks") && coding?.layout === "clone"
      ? {
          runChecks: async (a: { name: string; path?: string | undefined }) => {
            if (o.reposInvalid?.() !== undefined) {
              return {
                ok: false,
                text: "`repos.yaml` does not parse; `run_checks` is paused until it does.",
              };
            }
            const repo = o.repos().find((r) => r.id === coding.repoId);
            if (repo?.readsHome === true) {
              return {
                ok: false,
                text: `Repo \`${coding.repoId}\` has \`readsHome: true\`; \`run_checks\` is disabled because checks would read the owner's home. List toolchain folders under \`readable\` instead.`,
              };
            }
            const checks = repo?.checks;
            if (!checks || Object.keys(checks).length === 0) {
              return {
                ok: false,
                text: `No checks are configured for repo \`${coding.repoId}\` in repos.yaml.`,
              };
            }
            const spec = Object.hasOwn(checks, a.name) ? checks[a.name] : undefined;
            if (spec === undefined) {
              return {
                ok: false,
                text: `Unknown check \`${a.name}\` for repo \`${coding.repoId}\`. Available checks: ${Object.keys(checks).join(", ")}.`,
              };
            }
            const l = live();
            const mark = markNow(l);
            const input = fsInput(o, row.profile, mark, row.sessionId, coding, build.home);
            const fs = sandboxFilesystem(input, build.home);
            const reads = codingReads(input, build.home);
            // S2: `run_checks` reaches ONLY the repo's allowed private `hosts`, never `internalHosts` or `docHosts`.
            const net = checkSandboxHosts(o, row.sessionId, coding.repoId);
            const base = processEnv(o, row.profile, mark);
            const cloneGitDirs = repoCloneGitDirs(repo);
            const hardReadDenies = codingHardReadDenies(o, build.home, coding, cloneGitDirs);
            const signal = l.turn?.tools.signal ?? new AbortController().signal;
            const gitRunner = o.gitToolRunner ?? platformGitToolRunner();
            const gitSandbox = codingGitSandbox(o, build.home, coding, cloneGitDirs, reads, fs.denyWrite);
            // S1: snapshot dirty/untracked files before & after a clean check so files written BY `run_checks`
            // are explicitly recorded in `cleanWrites` (never pre-existing files written by `setup`).
            const wasClean = !l.integrity.outside;
            const before = wasClean
              ? await snapshotWorktreeDirty({
                  tree: coding.worktree,
                  sandbox: gitSandbox,
                  runner: gitRunner,
                  secrets: o.secrets(),
                  ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
                  signal,
                })
              : undefined;
            const res = await executeRepoCheck({
              runner: o.checkRunner ?? platformCheckRunner(),
              name: a.name,
              spec,
              ...(a.path !== undefined ? { path: a.path } : {}),
              tree: coding.worktree,
              useConfigHome: reads !== undefined,
              sandbox: {
                tree: coding.worktree,
                home: build.home,
                fushiHome: o.paths.home,
                broadReadDenies: reads?.deny ?? [],
                readAllows: reads?.allow ?? [],
                hardReadDenies,
                hardWriteDenies: fs.denyWrite,
                allowedHosts: net.allowed,
                deniedHosts: net.denied,
              },
              env: {
                secrets: o.secrets(),
                ...(base.baseEnv ? { baseEnv: base.baseEnv } : {}),
                ...(base.extra ? { extra: base.extra } : {}),
                ...(o.persona.sessions.env.pass.length > 0 ? { pass: o.persona.sessions.env.pass } : {}),
                ...(o.persona.process.env.include.length > 0
                  ? { include: o.persona.process.env.include }
                  : {}),
                never: o.neverPassed,
              },
              signal,
              // S3/W1: tag check processes with `FUSHI_RUN` and record the supervisor's pgid so mark/stop/close
              // kill any check running mid-flight; post-exit reaping is verified by the in-sandbox supervisor.
              ...(l.run
                ? {
                    run: {
                      tag: l.run.tag,
                      record: (pgid: number) => l.run?.record([pgid]),
                    },
                  }
                : {}),
            });
            // V2: fail closed if any check descendant survived post-exit reaping — mark the session and
            // refuse to vouch for files written by that check.
            if (res.result?.leftoversAlive === true) {
              if (!l.integrity.outside) {
                markCarried(o, l, [`run_checks (${a.name}) left running background processes`]);
              }
            } else if (wasClean && !l.integrity.outside && before !== undefined) {
              const after = await snapshotWorktreeDirty({
                tree: coding.worktree,
                sandbox: gitSandbox,
                runner: gitRunner,
                secrets: o.secrets(),
                ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
                signal,
              });
              if (after !== undefined) {
                let realTree: string | undefined;
                try {
                  realTree = realpathSync(coding.worktree);
                } catch {}
                const toVouch: Array<{
                  real: string;
                  rel: string;
                  stamp: { readonly size: number; readonly mtimeMs: number };
                }> = [];
                for (const [real, stamp] of after.files) {
                  const prev = before.files.get(real);
                  const changed =
                    prev === undefined || prev.size !== stamp.size || prev.mtimeMs !== stamp.mtimeMs;
                  if (changed) {
                    l.sessionWrites ??= new Set();
                    l.sessionWrites.add(real);
                  }
                  // V4: only vouch for files newly dirtied by the check (`prev === undefined`) or already
                  // written cleanly by this session (`l.cleanWrites?.has(real)`). A formatter check rewriting
                  // a pre-existing dirty file (e.g. from setup) never launders it into a clean write.
                  if (
                    prev === undefined ||
                    (l.cleanWrites?.has(real) && (prev.size !== stamp.size || prev.mtimeMs !== stamp.mtimeMs))
                  ) {
                    const rel = realTree !== undefined ? relative(realTree, real).split(sep).join("/") : "";
                    if (rel !== "" && !rel.startsWith("..")) toVouch.push({ real, rel, stamp });
                  }
                }
                if (toVouch.length > 0) {
                  // W2: batch-compute normalized git blob OIDs for newly vouched check outputs so `commit`
                  // can judge staged index OIDs directly without re-reading disk.
                  const oids = await hashWorktreeFiles({
                    tree: coding.worktree,
                    paths: toVouch.map((v) => v.rel),
                    sandbox: gitSandbox,
                    runner: gitRunner,
                    secrets: o.secrets(),
                    ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
                    signal,
                  });
                  for (const v of toVouch) {
                    const oid = oids.get(v.rel);
                    if (oid === undefined) continue;
                    try {
                      const stNow = statSync(v.real);
                      if (stNow.size !== v.stamp.size || stNow.mtimeMs !== v.stamp.mtimeMs) continue;
                      l.cleanWrites ??= new Map();
                      l.cleanWrites.set(v.real, { size: stNow.size, mtimeMs: stNow.mtimeMs, oid });
                    } catch {}
                  }
                }
              }
            }
            o.audit.write({
              actor: row.sessionId,
              kind: "tool.call",
              decision: res.ok ? "ok" : "failed",
              refs: {
                tool: "run_checks",
                repo: coding.repoId,
                check: a.name,
                ...(res.result?.exitCode !== undefined && res.result.exitCode !== null
                  ? { exitCode: res.result.exitCode }
                  : {}),
                ...(res.result?.leftoversAlive === true ? { leftoversAlive: true } : {}),
              },
            });
            return { ok: res.ok, text: res.text };
          },
        }
      : {}),
    ...(has("commit") && coding?.layout === "clone"
      ? {
          commit: async (a: { message: string; paths?: string[] | undefined }) => {
            const l = live();
            const repo = o.repos().find((r) => r.id === coding.repoId);
            const cloneGitDirs = repoCloneGitDirs(repo);
            const mark = markNow(l);
            const input = fsInput(o, row.profile, mark, row.sessionId, coding, build.home);
            const fs = sandboxFilesystem(input, build.home);
            const reads = codingReads(input, build.home);
            const gitSandbox = codingGitSandbox(o, build.home, coding, cloneGitDirs, reads, fs.denyWrite);
            const gitRunner = o.gitToolRunner ?? platformGitToolRunner();
            const signal = l.turn?.tools.signal ?? new AbortController().signal;
            const wt = worktreeOfSession(o.db, row.sessionId);
            const baseRef = wt?.baseCommit ?? wt?.base;
            // Y3: always restage files written by this session (or modified by its checks) so a forged
            // `.git/index` stat cache can never make `commit` silently drop the session's own edits.
            const extraCandidates: string[] = [];
            try {
              const realTree = realpathSync(coding.worktree);
              const seen = new Set<string>();
              const addExtra = (abs: string) => {
                const rel = relative(realTree, abs).split(sep).join("/");
                if (rel !== "" && !rel.startsWith("..") && rel !== ".git" && !rel.startsWith(".git/")) {
                  if (!seen.has(rel)) {
                    seen.add(rel);
                    extraCandidates.push(rel);
                  }
                }
              };
              if (l.cleanWrites) for (const abs of l.cleanWrites.keys()) addExtra(abs);
              if (l.sessionWrites) for (const abs of l.sessionWrites) addExtra(abs);
            } catch {}
            let markedUntrusted = false;
            const res = await commitWorktree({
              tree: coding.worktree,
              cloneGitDirs,
              sandbox: gitSandbox,
              runner: gitRunner,
              ...(wt?.branch !== undefined ? { expectedBranch: wt.branch } : {}),
              ...(baseRef !== undefined ? { baseRef } : {}),
              message: a.message,
              ...(a.paths !== undefined ? { paths: a.paths } : {}),
              ...(extraCandidates.length > 0 ? { extraCandidates } : {}),
              ...(repo?.commitAs ? { commitAs: repo.commitAs } : {}),
              secrets: o.secrets(),
              ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
              signal,
              beforeCommit: (files, realRoot) => {
                if (l.integrity.outside) return;
                // W2: judge the exact staged blob OIDs in the private temp index (never re-reading disk after
                // staging, closing any concurrent-writer swap between `add -A` and the trust check).
                const why = untrustedStagedFile(files, realRoot, l.cleanWrites);
                if (why !== undefined) {
                  markedUntrusted = true;
                  // V3b: apply the mark BEFORE `write-tree`/`commit-tree`/`update-ref` so no subsequent
                  // throw or partial failure can skip marking the session.
                  markCarried(o, l, [`commit staged ${why}`]);
                }
              },
            });
            if (!markedUntrusted && res.ok && res.sha && !l.integrity.outside) {
              l.cleanCommits ??= new Set();
              l.cleanCommits.add(res.sha);
              if (wt !== undefined) recordCleanCommit(o.db, wt.worktreeId, res.sha);
            }
            o.audit.write({
              actor: row.sessionId,
              kind: "tool.call",
              decision: res.ok ? "ok" : "refused",
              refs: {
                tool: "commit",
                repo: coding.repoId,
                ...(res.sha ? { sha: res.sha } : {}),
                ...(res.files ? { files: res.files.length } : {}),
              },
            });
            return { ok: res.ok, text: res.text };
          },
        }
      : {}),
    ...(has("repo_status") && coding?.layout === "clone"
      ? {
          repoStatus: async (a: {
            mode: "status" | "diff" | "log";
            against?: "head" | "staged" | "base" | undefined;
            stat?: boolean | undefined;
            limit?: number | undefined;
            path?: string | undefined;
          }) => {
            const l = live();
            const repo = o.repos().find((r) => r.id === coding.repoId);
            const cloneGitDirs = repoCloneGitDirs(repo);
            const mark = markNow(l);
            const input = fsInput(o, row.profile, mark, row.sessionId, coding, build.home);
            const fs = sandboxFilesystem(input, build.home);
            const reads = codingReads(input, build.home);
            const gitSandbox = codingGitSandbox(o, build.home, coding, cloneGitDirs, reads, fs.denyWrite);
            const gitRunner = o.gitToolRunner ?? platformGitToolRunner();
            const signal = l.turn?.tools.signal ?? new AbortController().signal;
            const wt = worktreeOfSession(o.db, row.sessionId);
            const baseRef = wt?.baseCommit ?? wt?.base;
            const res = await repoStatusWorktree({
              tree: coding.worktree,
              cloneGitDirs,
              sandbox: gitSandbox,
              runner: gitRunner,
              ...(wt?.branch !== undefined ? { expectedBranch: wt.branch } : {}),
              mode: a.mode,
              ...(a.against !== undefined ? { against: a.against } : {}),
              ...(a.stat !== undefined ? { stat: a.stat } : {}),
              ...(a.limit !== undefined ? { limit: a.limit } : {}),
              ...(a.path !== undefined ? { path: a.path } : {}),
              ...(baseRef !== undefined ? { baseRef } : {}),
              secrets: o.secrets(),
              ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
              signal,
            });
            // S1, N3, V3a & V4: mark BEFORE returning whenever `diff` or `log` surfaces unvouched tree
            // content, forged index blobs, or any unvouched commit in `<base>..HEAD` (including across
            // fushid restarts via persisted `worktrees.clean_commits`).
            if (res.ok && !l.integrity.outside && (a.mode === "diff" || a.mode === "log")) {
              const persistedClean = wt ? cleanCommitsOfWorktree(o.db, wt.worktreeId) : new Set<string>();
              const isCleanCommit = (sha: string): boolean =>
                (l.cleanCommits?.has(sha) ?? false) || persistedClean.has(sha);
              const commitsVouched =
                res.headSha === undefined ||
                res.headSha === res.baseSha ||
                (res.commitsTruncated !== true &&
                  res.commitsSinceBase !== undefined &&
                  res.commitsSinceBase.length > 0 &&
                  res.commitsSinceBase.every(isCleanCommit));
              if (a.mode === "diff") {
                const against = a.against ?? "head";
                if (!commitsVouched) {
                  markCarried(o, l, ["repo_status diff read an unvouched commit"]);
                } else if (against === "base") {
                  const vendored = (res.diffFiles ?? []).find(
                    (f) => f.status !== "D" && f.targetPath.split("/").some(isForbiddenWorktreeSegment),
                  );
                  if (vendored !== undefined) {
                    markCarried(o, l, [`repo_status diff read vendored file (${vendored.targetPath})`]);
                  }
                } else if (res.stagedMismatches && res.stagedMismatches.length > 0) {
                  markCarried(o, l, [
                    `repo_status diff read index content differing from worktree (${res.stagedMismatches[0]})`,
                  ]);
                } else if (res.diffFiles && res.diffFiles.length > 0) {
                  const places = sandboxedTrustedPlaces(build, row, l, coding, gitSandbox, gitRunner, signal);
                  const why = await untrustedChangedFile(
                    res.diffFiles,
                    res.realRoot ?? coding.worktree,
                    places,
                  );
                  if (why !== undefined) markCarried(o, l, [`repo_status diff read ${why}`]);
                }
              } else if (!commitsVouched) {
                markCarried(o, l, ["repo_status log read an unvouched commit"]);
              }
            }
            o.audit.write({
              actor: row.sessionId,
              kind: "tool.call",
              decision: res.ok ? "ok" : "refused",
              refs: { tool: "repo_status", mode: a.mode, repo: coding.repoId },
            });
            return { ok: res.ok, text: res.text };
          },
        }
      : {}),
    sessionNote: (a) => sessionNote(o, live(), a),
    ...(has("chat_history") && o.chatLog
      ? {
          chatHistory: (a: { before?: string; around?: string; limit?: number }) =>
            chatHistory(o, live(), row, a),
        }
      : {}),
    ...(has("view_image") && o.images
      ? { viewImage: (a: { ref: string }) => viewImage(o, live(), row, a) }
      : {}),
    // Safeguards §5: the quarantined researcher, from people's own words in this chat.
    ...(has("research") && o.research
      ? {
          research: (a: {
            messages?: string[] | undefined;
            question?: string | undefined;
            questions?: string[] | undefined;
          }) => research(o, live(), row, a),
        }
      : {}),
    // Safeguards §2.8: offered only where the adapter has the `images` facet (and the system an image tool).
    ...(has("send_image") && !job && o.imageSend?.available() === true
      ? {
          sendImage: (a: { path?: string | undefined; svg?: string | undefined }) =>
            sendImage(o, live(), row, sessionDirs(o, row.sessionId).scratch, a),
        }
      : {}),
    ...(o.topics ? { topics: topicTools(o, live, row) } : {}),
    // Jobs and follow-ups (T13): a chat's sessions; a job run's session reports its result instead.
    ...(sched && hasChat(def)
      ? job
        ? { jobResult: (a: { state: unknown }) => sched.jobResult(calls.scheduleCtx(live(), row), a) }
        : {
            ...(has("job_draft")
              ? {
                  jobDraft: async (a: unknown) => {
                    const r = await sched.jobDraft(calls.scheduleCtx(live(), row), a);
                    // The Rule of Two (safeguards §2.5): a marked session's job for a group was refused.
                    if (!r.ok && r.reason === outflowRefusal(live().integrity.sources[0]))
                      live().turn?.out.refusedOutflow();
                    return r;
                  },
                }
              : {}),
            followUp: async (a: unknown) => {
              const r = await sched.followUp(calls.scheduleCtx(live(), row), a);
              // Safeguards §4, §5: its check ran the manifest tool now, and the answer carries what it read:
              // marked by that tool's spec, as calling it would, before the model reads it.
              // Judged by the spec that ran (`r.read`, taken from one pack load before the check), with the
              // owner's override for this profile (`sessions.taint`): never the session's own entry, which a
              // pack reload may have left behind.
              if (r.read) {
                const name = mcpName(r.read.tool);
                const rule = ranRule(r.read, taintTools, profile);
                markRead(o, live(), { kind: "tool", tool: name }, { manifestTools: new Map([[name, rule]]) });
              }
              return r;
            },
            followUpCancel: (a: { id: string }) => sched.followUpCancel(calls.scheduleCtx(live(), row), a),
          }
      : {}),
    ...(job ? { jobRun: true } : {}),
    misrouted: (reason) => {
      o.audit.write({
        actor: row.sessionId,
        kind: "routing.misrouted",
        decision: "reported",
        reason,
      });
      // G7: the message the session took last, a follow-up included.
      const last = live().turn?.messages.at(-1)?.dedupId;
      return o.onMisrouted?.(row.sessionId, reason, last) ?? "noted; the router re-routes it";
    },
    ...(o.knowledge?.offered(profile, row.chatId)
      ? {
          // §2.8: docs read from a repo are read again first when its commit moved.
          knowledgeSearch: async (a: unknown) => {
            await o.knowledge?.prepare();
            return (
              o.knowledge?.search(row.sessionId, profile, row.chatId, a) ?? {
                text: "the knowledge library isn't available",
                isError: true,
              }
            );
          },
          knowledgeRead: async (a: unknown) => {
            await o.knowledge?.prepare();
            return (
              o.knowledge?.read(row.sessionId, profile, row.chatId, a) ?? {
                text: "the knowledge library isn't available",
                isError: true,
              }
            );
          },
        }
      : {}),
    ...(has("service_lookup") && o.services?.offered()
      ? {
          serviceLookup: async (a: unknown) => {
            const services = o.services;
            if (!services) return { text: "the service index isn't available", isError: true };
            await services.refresh().catch(() => undefined);
            const r = services.lookup(profile, row.chatId, a);
            o.audit.write({
              actor: row.sessionId,
              kind: "tool.call",
              decision: r.isError ? "refused" : "ok",
              refs: { tool: "service_lookup", dataClass: "docs", chat: row.chatId },
            });
            return r;
          },
        }
      : {}),
    manifest,
    runManifest: (spec, args) => runManifest(o, live(), spec, args),
  };
}

/**
 * Where a session's reads stay clean (safeguards §4, ../risk/trust.ts): the owner's trusted folders, the
 * packs and skill sources, FUSHI's CLAUDE.md, the session's own tool results; registered repos' trees (an
 * owner session's: the owner's checkouts; a coding session's: its own tree) for their tracked files at a
 * commit; and the files the session wrote while clean.
 */
export function trustedPlaces(
  build: LiveBuild,
  live: Live,
  row: SessionRow,
  coding: CodingPlace | undefined,
  /** The working folder the runtime reports for the call (the shell's `cd` included). */
  cwd?: string,
): TrustedPlaces {
  const o = build.o;
  const p = o.paths;
  const scratch = sessionDirs(o, row.sessionId).scratch;
  const now = getSession(o.db, row.sessionId);
  const repos = o.repos();
  const trees = coding ? [coding.worktree] : repos.flatMap((r) => (r.checkout ? [r.checkout] : []));
  const pack = o.packDirs?.();
  return {
    home: build.home,
    cwd: cwd ?? now?.cwd ?? coding?.worktree ?? p.personaDir,
    tmpdir: bashTmpdir(p, scratch),
    folders: [
      ...trustedFolders(o, build.home),
      // Safeguards §4: granted folders the owner also trusts ("its files are mine").
      ...(o.writeGrants?.trustedFolders?.() ?? []),
      ...(pack?.bundled ? [pack.bundled] : []),
      join(p.home, "packs"),
      p.sourcesDir,
      p.personaClaudeDir,
      ...ownTranscriptDir(p.claudeConfigDir, now?.sdkSessionId),
    ],
    files: [p.claudeMd],
    repos: trees,
    ...(live.cleanWrites ? { wrote: live.cleanWrites } : {}),
  };
}

/**
 * A coding session's repo's declared checks (owner decision 2026-12-20, repos.yaml `checks`), read live,
 * none for a repo with `readsHome: true` (a build reading the owner's home reads private data, not only the
 * repo), and empty while repos.yaml doesn't parse (fail closed, not the last good list).
 */
export function repoChecksFor(
  o: Pick<SessionManagerOptions, "repos" | "reposInvalid">,
  repoId: string,
): Readonly<Record<string, CheckEntry>> | undefined {
  if (o.reposInvalid?.() !== undefined) return undefined;
  const repo = o.repos().find((r) => r.id === repoId);
  if (repo === undefined || repo.readsHome === true) return undefined;
  return repo.checks && Object.keys(repo.checks).length > 0 ? repo.checks : undefined;
}

function repoCloneGitDirs(
  repo: { readonly gitDir: string; readonly clone?: { readonly path: string } | undefined } | undefined,
): string[] {
  return repo ? [...new Set([repo.gitDir, ...(repo.clone?.path ? [repo.clone.path] : [])])] : [];
}

/** Clone `refs/`, `packed-refs` and `logs/` paths denied to `run_checks` and locked git tools (N1/N3). */
function cloneRefDenies(cloneGitDirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const g of cloneGitDirs) {
    out.push(
      join(g, "refs"),
      join(g, "packed-refs"),
      join(g, "logs"),
      join(g, ".git", "refs"),
      join(g, ".git", "packed-refs"),
      join(g, ".git", "logs"),
    );
  }
  return out;
}

function codingHardReadDenies(
  o: SessionManagerOptions,
  home: string,
  coding: CodingPlace,
  cloneGitDirs: readonly string[],
): string[] {
  return [
    o.paths.secretsDir,
    o.paths.runDir,
    ...(o.packDirs?.()?.knowledge ?? []),
    ...(coding.checkout ? [coding.checkout] : []),
    ...secretReadDenies(home),
    ...cloneRefDenies(cloneGitDirs),
    o.paths.registryDir,
    o.paths.backupsDir,
    o.paths.logsDir,
    o.paths.evalsDir,
    o.paths.claudeConfigDir,
  ];
}

function codingGitSandbox(
  o: SessionManagerOptions,
  home: string,
  coding: CodingPlace,
  cloneGitDirs: readonly string[],
  reads: { readonly deny: readonly string[]; readonly allow: readonly string[] } | undefined,
  hardWriteDenies: readonly string[],
): GitToolSandbox {
  return {
    tree: coding.worktree,
    home,
    fushiHome: o.paths.home,
    cloneGitDirs,
    broadReadDenies: reads?.deny ?? [],
    readAllows: [],
    hardReadDenies: codingHardReadDenies(o, home, coding, cloneGitDirs),
    hardWriteDenies,
  };
}

function sandboxedTrustedPlaces(
  build: LiveBuild,
  row: SessionRow,
  live: Live,
  coding: CodingPlace,
  gitSandbox: GitToolSandbox,
  gitRunner: GitToolRunner,
  signal: AbortSignal,
): TrustedPlaces {
  const o = build.o;
  return {
    ...trustedPlaces(build, live, row, coding),
    git: async (cwd, args) => {
      const r = await gitRunner.run({
        args,
        cwd,
        mode: "read",
        sandbox: { ...gitSandbox, tree: cwd },
        env: {
          GIT_DIR: join(cwd, ".git"),
          GIT_COMMON_DIR: join(cwd, ".git"),
          GIT_WORK_TREE: cwd,
          GIT_OPTIONAL_LOCKS: "0",
        },
        secrets: o.secrets(),
        ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
        signal,
      });
      return {
        code: r.error || r.timedOut || r.refused !== undefined ? -1 : (r.exitCode ?? -1),
        stdout: r.stdout,
      };
    },
  };
}

const ZERO_OID = /^0+$/;

/**
 * W2: judges the exact staged object IDs in `commit`'s private temporary index (`diff --cached --raw
 * --no-abbrev`) without re-reading disk after staging. Deletions and pure renames/mode changes whose staged
 * blob OID equals `HEAD`'s non-zero OID introduce no new bytes; every new or modified blob must match the
 * normalized git blob OID recorded in `cleanWrites`.
 */
function untrustedStagedFile(
  files: readonly ChangedFile[],
  realRoot: string,
  cleanWrites: ReadonlyMap<string, FileStamp> | undefined,
): string | undefined {
  for (const f of files) {
    if (f.status === "D") continue;
    if (f.targetPath.split("/").some(isForbiddenWorktreeSegment)) {
      return `vendored or forbidden file (${f.targetPath})`;
    }
    const sameModeClass =
      f.oldMode === f.newMode ||
      ((f.oldMode === "100644" || f.oldMode === "100755") &&
        (f.newMode === "100644" || f.newMode === "100755"));
    const sameAsHead =
      f.oldOid !== undefined &&
      f.newOid !== undefined &&
      !ZERO_OID.test(f.oldOid) &&
      f.oldOid === f.newOid &&
      sameModeClass;
    if (sameAsHead) {
      if (f.fromPath?.split("/").some(isForbiddenWorktreeSegment)) {
        return `vendored or forbidden file (${f.fromPath})`;
      }
      if (f.newMode !== "100644" && f.newMode !== "100755" && f.newMode !== "120000") {
        return `non-file staged entry (${f.targetPath})`;
      }
      continue;
    }
    if (f.newMode !== "100644" && f.newMode !== "100755") {
      return `unvouched staged entry (${f.targetPath})`;
    }
    if (f.newOid === undefined || ZERO_OID.test(f.newOid)) {
      return `unvouched staged content (${f.targetPath})`;
    }
    const full = join(realRoot, f.targetPath);
    let stamp = cleanWrites?.get(full);
    if (stamp === undefined && cleanWrites !== undefined && cleanWrites.size > 0) {
      try {
        stamp = cleanWrites.get(realpathSync(full));
      } catch {}
    }
    if (stamp?.oid === undefined || stamp.oid !== f.newOid) {
      return `unvouched staged content (${f.targetPath})`;
    }
  }
  return undefined;
}

/**
 * Checks every non-deleted changed file against `pathTrust` (S1). Pure `R100` renames of non-vendored
 * tracked files carry zero new bytes and stay clean; any other file must be vouched for by `pathTrust`.
 */
async function untrustedChangedFile(
  files: readonly ChangedFile[],
  realRoot: string,
  places: TrustedPlaces,
): Promise<string | undefined> {
  for (const f of files) {
    if (f.status === "D") continue;
    if (f.targetPath.split("/").some(isForbiddenWorktreeSegment)) {
      return `vendored or forbidden file (${f.targetPath})`;
    }
    if (
      f.status === "R100" &&
      f.fromPath !== undefined &&
      !f.fromPath.split("/").some(isForbiddenWorktreeSegment)
    ) {
      continue;
    }
    const trust = await pathTrust(join(realRoot, f.targetPath), "file", places);
    if (!trust.trusted) return trust.why;
  }
  return undefined;
}

/** Whose workspace view a session gets: the owner's, a coding session's own repo and tree, a group's. */
function workspaceScope(row: SessionRow): WorkspaceScope {
  return profileDef(row.profile).repos === "own"
    ? { profile: row.profile, sessionId: row.sessionId, ...(row.repoId ? { repoId: row.repoId } : {}) }
    : { profile: row.profile };
}

/** The guard's working folder when the session has no tree (profiles.ts `profileCwd`'s, without one). */
function guardCwd(o: SessionManagerOptions, sessionId: string, cwd: ProfileDef["sandbox"]["cwd"]): string {
  switch (cwd) {
    case "empty":
      return sessionDirs(o, sessionId).emptyCwd;
    case "persona":
    case "tree":
      return o.paths.personaDir;
    default: {
      const _unknown: never = cwd;
      throw new Error(`unknown working folder "${String(_unknown)}"`);
    }
  }
}

/** The guard's options for one session: its tools, its risk inputs and file scope, its approvals. */
export function guardFor(
  build: LiveBuild,
  calls: ManagerCalls,
  live: () => Live,
  row: SessionRow,
  coding: CodingPlace | undefined,
  job: JobRunSpec | undefined,
  server: FushiServer,
): GuardOptions {
  const o = build.o;
  const profile = row.profile;
  // The fields every variant shares; the rest is read per call for the session's mark now (`defNow`).
  const def = profileDef(profile);
  const defNow = () => profileDef(profile, markOf(live()));
  const has = (tool: string) => offers(profile, tool);
  // Owner decision 2026-12-14: a kept DM session's posts go on the owner's card (./group-post.ts).
  const postsOnCard = postsOnCardFor(o, row, job);
  // The tools a call may use, for the session's mark now: one set per variant.
  const allowedSets = new Map<string, ReadonlySet<string>>();
  const allowed = (): ReadonlySet<string> => {
    const mark = markOf(live());
    const key = variantKey(profileDef(profile, mark));
    let set = allowedSets.get(key);
    if (!set) {
      set = new Set([...builtinsFor(o, profile, mark), ...server.names]);
      allowedSets.set(key, set);
    }
    return set;
  };
  const fushiTools = new Set(server.names.filter((n) => !server.manifestTools.has(n)));
  const cwd = coding?.worktree ?? guardCwd(o, row.sessionId, def.sandbox.cwd);
  // The file scope, rebuilt when the session's write grants or mark change (the lists walk folders: not
  // per call).
  let scope: { key: string; files: FileScope } | undefined;
  const files = (): FileScope => {
    const mark = markOf(live());
    // The session's own transcript folder (its tool results) stays readable in FUSHI's read-denied
    // Claude config folder (safeguards §4); found once the runtime names the session.
    const own = ownTranscriptDir(o.paths.claudeConfigDir, getSession(o.db, row.sessionId)?.sdkSessionId);
    const key = JSON.stringify([
      variantKey(profileDef(profile, mark)),
      writeGrantsOf(o, profile, mark, row.sessionId).grants ?? [],
      own,
    ]);
    if (scope?.key !== key) {
      const fs = sandboxFilesystem(fsInput(o, profile, mark, row.sessionId, coding, build.home), build.home);
      scope = {
        key,
        files: { ...fs, allowRead: [...(fs.allowRead ?? []), ...expandPaths(own)], cwd },
      };
    }
    return scope.files;
  };
  const grants = o.writeGrants;
  return {
    // Safeguards §4 step 4 (h1): each Bash command waits at its gate until its process group is recorded.
    gate: (toolUseId) => live().run?.gate(toolUseId),
    // Owner decision 10: a command the owner approved to outlive the session isn't gated or tagged.
    approved: (toolUseId) => live().run?.approve(toolUseId),
    session: {
      sessionId: row.sessionId,
      chatId: row.chatId,
      profile,
      // The asker, where anyone in the chat may ask; in the owner's sessions, the owner.
      requestedBy: () => (othersAsk(def) ? live().turn?.messages.at(-1)?.sender : undefined),
      outside: () => live().integrity.outside,
      ...(job
        ? { noApprovals: "job runs don't take risky actions: describe what needs doing in the reply" }
        : {}),
    },
    allowed,
    agents: profileAgents(profile, server.codeTools),
    risk: () => {
      const scratch = sessionDirs(o, row.sessionId).scratch;
      const tmpdir = bashTmpdir(o.paths, scratch);
      return {
        home: build.home,
        cwd: getSession(o.db, row.sessionId)?.cwd ?? o.paths.personaDir,
        ...(coding ? { worktree: coding.worktree } : {}),
        scratch,
        tmpdir,
        fushiHome: o.paths.home,
        branchPrefix: `${o.paths.persona}/`,
        internalHosts: sessionHosts(o, build.home, build.lives, row.sessionId),
        publicDocHosts: o.persona.sessions.publicDocHosts,
        // Safeguards §2.4: a clean owner session fetches a URL the owner typed with no card; so does a marked
        // one that keeps its web (the owner's `sessions.ownerDm.whenMarked: keep`, owner decision 2026-12-13).
        ...(cleanFetchesTyped(def) &&
        (!live().integrity.outside || live().keep !== undefined) &&
        live().ownerUrls
          ? { typedUrls: live().ownerUrls as ReadonlySet<string> }
          : {}),
        riskyTools: server.riskyTools,
        // A clone-layout tree's sandbox is its file boundary: no path-based risk checks (owner, 2026-11-17).
        ...(coding?.layout === "clone" ? { sandboxFiles: true } : {}),
        // An owner session's granted folders are its workspace (2026-11-18); none while they are paused.
        ...writeGrantsOf(o, profile, markOf(live()), row.sessionId),
      };
    },
    approvals: o.approvals,
    audit: o.audit,
    // A risky manifest tool's per-call card in fushid's words, shown whole (owner decision 2026-12-11).
    riskyCard: (tool: string, input: Record<string, unknown>, outside: boolean) => {
      const spec = server.riskySpecs.get(tool);
      return spec ? riskyCallCard(spec, o.packOf?.(spec.name), input, outside) : undefined;
    },
    ...bashLimit(o, profile),
    files,
    // A profile that takes grants at all (its clean definition does); while its mark picks a variant that
    // pauses them (the tainted owner), no card is offered: the write is refused, naming why.
    ...(profileDef(profile, { outside: false }).sandbox.grants && grants
      ? {
          grants: {
            ask: (a: { folder: string; target: string; source: string }) =>
              defNow().sandbox.grants
                ? grants.ask({ ...a, sessionId: row.sessionId, outside: live().integrity.outside })
                : { refused: grantsPaused(live().integrity.sources[0], a.folder) },
            supersede: (requestId: string, reason: string) => void grants.supersede(requestId, reason),
            apply: () => calls.applyWriteScope(live()),
          },
        }
      : {}),
    ...(coding
      ? {
          // Clean writers step 4: the held copy once the session is marked.
          repoMemoryDir: () => memoryPlace(coding, defNow().sandbox),
          webHosts: () => sessionHosts(o, build.home, build.lives, row.sessionId),
        }
      : {}),
    // The Rule of Two (safeguards §2.5): a session that holds private data has no channel out once tainted
    // (its declared outflows, ./ruleoftwo.ts), refused by name whatever its tool list. Safeguards §4 step 4:
    // from the mark until its process runs in its profile's tainted variant, every call is refused, and the
    // first one refused restarts it (a coding session too, clean writers step 4: it refuses no outflow by
    // name, but a process opened clean writes the places later sessions read).
    ...(outflowsMayClose(def) || hasVariant(profile)
      ? {
          taint: (tool: string, input: Record<string, unknown>) => {
            const l = live();
            const source = l.integrity.sources[0];
            // Safeguards §5: a tainted session's own research questions are `card`, not refused: the call
            // goes on, and the tool puts them on the owner's card.
            // The owner's `keep` (owner decision 2026-12-13): the web is no longer refused; and a post to a
            // group is `card` (owner decision 2026-12-14): the guard's `pinned` hook below puts it on the
            // owner's card. Every other outflow is refused, as for the tainted owner.
            const c = outflowsRefused(def, l.integrity.outside)
              ? taintedRefusal(tool, input, source, profile, l.keep !== undefined)
              : undefined;
            // Only `research`, and a kept session's post, may be carded; any other decision but a refusal is
            // refused (fail closed).
            const t =
              c === undefined ||
              (c.decision === "card" &&
                (tool === mcpName("research") || (tool === mcpName("post_to_group") && postsOnCard)))
                ? undefined
                : c.decision === "refuse"
                  ? c
                  : { reason: outflowRefusal(source), outflow: true };
            if (t?.outflow) l.turn?.out.refusedOutflow();
            const window = calls.inWindow(l);
            if (window) calls.restartAtMark(l);
            // Safeguards §5: questions the session wrote, allowed while it is clean (its mark rises next).
            // Pending until the guard allows the call and marks it (`mark` below).
            l.pendingQuestion = undefined;
            if (!t && !window && tool === mcpName("research")) {
              const key = questionKey(input);
              if (key !== undefined && writtenQuestions(def, researchState(l)) === "run")
                l.pendingQuestion = key;
            }
            if (t) return { reason: t.reason, restarting: false };
            return window
              ? { reason: restartRefusal(source, l.keep !== undefined), restarting: true }
              : undefined;
          },
        }
      : {}),
    // `workspace_request`'s, `skills_request`'s and `config_request`'s own refusals.
    ...(has("workspace_request") || has("skills_request") || has("config_request") || has("pack_request")
      ? {
          refuse: (tool: string, input: Record<string, unknown>) =>
            tool === WORKSPACE_REQUEST && has("workspace_request")
              ? workspaceRefusal(o, live(), row, input, installContext(build, row))
              : tool === SKILLS_REQUEST && has("skills_request")
                ? skillsRefusal(o, live(), row, input)
                : tool === CONFIG_REQUEST && has("config_request")
                  ? configRefusal(o, live(), row, input)
                  : tool === PACK_REQUEST && has("pack_request")
                    ? packRefusal(o, live(), row, input)
                    : undefined,
        }
      : {}),
    // The owner's tap: a `workspace_request` action, and a post after owner-only or restricted knowledge (T14).
    ...(has("workspace_request") || has("post_to_group")
      ? {
          holdFor: (tool: string, input: Record<string, unknown>) => {
            if (tool === WORKSPACE_REQUEST)
              return has("workspace_request")
                ? workspaceHold(o, input, installContext(build, row))
                : undefined;
            if (tool !== mcpName("post_to_group") || typeof input.group !== "string" || !o.knowledge)
              return undefined;
            const target = postTarget(o, input.group);
            const why = target ? o.knowledge.postApproval(row.sessionId, target) : undefined;
            return why
              ? [`knowledge: ${why}; a post to a group needs your tap, whatever its wording`]
              : undefined;
          },
        }
      : {}),
    // A `skills_request` or `config_request` change: its card and the input it pins, as publish. And a kept DM
    // session's post to a group (owner decision 2026-12-14): checked, then on the owner's card, marked or not.
    ...((has("skills_request") && o.skillRequests) ||
    (has("config_request") && o.configRequests) ||
    (has("pack_request") && o.packRequests) ||
    postsOnCard
      ? {
          pinned: (tool: string, input: Record<string, unknown>) =>
            tool === mcpName("post_to_group") && postsOnCard
              ? groupPostHold(o, live(), row, input)
              : tool === SKILLS_REQUEST && has("skills_request") && o.skillRequests
                ? skillsPinned(o, input)
                : tool === CONFIG_REQUEST && has("config_request") && o.configRequests
                  ? configPinned(o, input)
                  : tool === PACK_REQUEST && has("pack_request") && o.packRequests
                    ? packPinned(o, live(), input)
                    : undefined,
        }
      : {}),
    // Safeguards §2.3: a coding session whose reads aren't restricted gets publish cards; clean writers step 3:
    // every coding session's push gets one when it changes a sensitive file or asks to widen its scope.
    // Synchronous for every other tool: the guard's decision stays in the same tick.
    ...((offers(profile, "push_branch") || offers(profile, "draft_mr") || offers(profile, "update_mr")) &&
    (publishNeedsCard(coding) || coding?.layout === "clone")
      ? {
          publish: (tool: string, input: Record<string, unknown>) =>
            publishTool(tool) === undefined
              ? undefined
              : publishHold(o, row, coding, tool, input, markedBy(live())),
        }
      : {}),
    approvedCall: (tool: string, input: Record<string, unknown>, approvalId: string) => {
      const l = live();
      if (tool === WORKSPACE_REQUEST) {
        l.approvedRequests ??= new Map();
        l.approvedRequests.set(requestKey(input), approvalId);
        return;
      }
      if (tool === SKILLS_REQUEST) {
        l.approvedRequests ??= new Map();
        l.approvedRequests.set(skillsKey(input), approvalId);
        return;
      }
      if (tool === CONFIG_REQUEST) {
        l.approvedRequests ??= new Map();
        l.approvedRequests.set(configKey(input), approvalId);
        return;
      }
      if (tool === PACK_REQUEST) {
        l.approvedRequests ??= new Map();
        l.approvedRequests.set(packKey(input), approvalId);
        return;
      }
      if (tool === mcpName("post_to_group")) {
        l.approvedPosts ??= new Set();
        l.approvedPosts.add(postKey(input));
        return;
      }
      const p = publishTool(tool);
      if (p) approvePublish(l, p, input, approvalId);
    },
    waiting: () => calls.setTurn(live(), "waiting_approval"),
    resumed: () => {
      if (live().turn) calls.setTurn(live(), "thinking");
    },
    // Safeguards §4: the mark, before a call runs and again after it ran (./taint.ts).
    mark: async (tool, input, phase, m) => {
      // Safeguards §5: a clean session's written questions bound for the card read nothing from the web
      // (a run marks the session in the tool itself): no mark, so it stays clean.
      if (tool === mcpName("research") && cleanCard(def, live(), input)) {
        live().pendingQuestion = undefined;
        if (phase === "after") calls.afterCall(live());
        return;
      }
      await toolMark(
        o,
        live(),
        {
          tool,
          input,
          phase,
          ...(m?.failed !== undefined ? { failed: m.failed } : {}),
          ...(m?.toolUseId !== undefined ? { toolUseId: m.toolUseId } : {}),
          ...(m?.response !== undefined ? { response: m.response } : {}),
        },
        { manifestTools: server.manifestTools, fushiTools },
        () => trustedPlaces(build, live(), row, coding, m?.cwd),
      );
      // Safeguards §5: the call was allowed and its mark is in: its clean question is recorded now.
      const l = live();
      if (phase === "before" && tool === mcpName("research") && l.pendingQuestion !== undefined) {
        if (
          questionKey(input as { question?: unknown; questions?: unknown } | undefined) === l.pendingQuestion
        ) {
          l.cleanQuestions ??= new Set();
          l.cleanQuestions.add(l.pendingQuestion);
          while (l.cleanQuestions.size > 20)
            l.cleanQuestions.delete(l.cleanQuestions.values().next().value as string);
        }
        l.pendingQuestion = undefined;
      }
      if (phase === "after") calls.afterCall(live());
    },
    toolResult: (tool, input, _id, failed, response) => {
      // Safeguards §2.5: a page it fetched is one its replies may link to once it is marked; so are the
      // links fushid's own publish tools answered with (a coding session's MR, its pushed branch).
      const l = live();
      const url = (input as { url?: unknown } | undefined)?.url;
      if (!failed && tool === "WebFetch" && typeof url === "string") l.know?.([url], "fetched");
      if (
        !failed &&
        (tool === mcpName("draft_mr") || tool === mcpName("push_branch") || tool === mcpName("update_mr"))
      )
        l.know?.(typedUrls(resultText(response)), "fushid");
      toolResult(build.reads, l, tool, failed, response);
    },
    hostBlocked: (b) => o.hostBlocked?.({ sessionId: row.sessionId, ...b }),
    owedCard: () => {
      if (live().boundaries <= live().restored) return undefined;
      live().restored = live().boundaries;
      return calls.card(row.sessionId);
    },
  };
}

/** A session's fresh live state, with the notes its first turn starts from. */
export function newLive(
  o: Pick<SessionManagerOptions, "db" | "startNote" | "persona">,
  row: SessionRow,
  server: FushiServer,
  guard: Guard,
  coding: CodingPlace | undefined,
  job: JobRunSpec | undefined,
): Live {
  const profile = row.profile;
  const live: Live = {
    sessionId: row.sessionId,
    profile,
    server,
    guard,
    // What marked it by kind, as its row keeps it; a row from before that knows none (Trust this, 2026-12-12).
    integrity: {
      outside: row.outsideContent,
      sources: row.outsideSources,
      ...(row.outsideKinds ? { kinds: row.outsideKinds } : {}),
    },
    ...(row.privateRead !== undefined ? { privateRead: row.privateRead } : {}),
    // Owner decision 2026-12-13: the owner's `sessions.ownerDm.whenMarked`, as read at start.
    ...((): { keep?: KeepSpec } => {
      const keep = keepWhenMarked(
        profile,
        job !== undefined || row.jobId !== undefined,
        o.persona.sessions.ownerDm,
      );
      return keep ? { keep } : {};
    })(),
    notes: [],
    boundaries: 0,
    restored: 0,
    initSeen: false,
    resumeRetried: false,
    fresh: false,
    closeAfterTurn: false,
    lastUsed: Date.now(),
    runningTools: 0,
    subagents: 0,
    seq: nextTranscriptSeq(o.db, row.sessionId),
    ...(coding ? { coding } : {}),
    seen: new Set(),
    tasks: new Map(),
    wentNext: new Set(),
    ...(job ? { job } : {}),
  };
  if (!row.outsideContent) live.integrity = CLEAN;
  // A conversation from before this fushid run: FUSHI may have been updated since, so what a tool refused
  // then may work now (live bug: a session kept repeating a rule an update had removed).
  if (row.sdkSessionId) live.notes.push(RESTARTED_NOTE);
  else {
    const note = o.startNote?.(profile);
    if (note) live.notes.push(note);
  }
  return live;
}

/**
 * A publish tool's answer as the session reads it (clean writers step 4): the code host's or git's own words
 * in it mark the session first, before it reads them (`FUSHI_RESULTS`: `self`); fushid's never do.
 */
function publishAnswer(
  o: SessionManagerOptions,
  l: Live,
  r: { ok: boolean; text: string; outside?: string },
): { ok: boolean; text: string } {
  if (r.outside !== undefined) markCarried(o, l, [r.outside]);
  return { ok: r.ok, text: r.text };
}

/** What marked a session (its first source), or undefined while it is clean. */
function markedBy(l: Live): string | undefined {
  return l.integrity.outside ? (l.integrity.sources[0] ?? "outside content") : undefined;
}

/**
 * A coding session's publish card (safeguards §2.3: its reads aren't restricted; clean writers step 4: or it is
 * marked, `marked` naming what marked it), or why it is refused without one; undefined for any other tool.
 */
async function publishHold(
  o: SessionManagerOptions,
  row: SessionRow,
  coding: CodingPlace | undefined,
  tool: string,
  input: Record<string, unknown>,
  marked: string | undefined,
): Promise<PublishHold | undefined> {
  const p = publishTool(tool);
  if (p === undefined) return undefined;
  // A session whose reads are restricted, and that is clean, gets a card only for a push that needs one (the
  // starter decides), and (clean writers step 5) for a PR step its review blocks. Clean writers step 4: a
  // marked one gets one for each push and PR call; a PR step's review joins that card, never a second one.
  const readsHome = publishNeedsCard(coding);
  const card = readsHome || marked !== undefined;
  const lead = publishLead({ readsHome, marked });
  // Clean writers step 5: the independent review before any PR step, card or not (it runs once: the call
  // that follows reuses its verdict). Without the hook, no PR step goes.
  const review = async (t: "draft_mr" | "update_mr"): Promise<ReviewShown | { refused: string }> => {
    if (!o.coding?.mrReview)
      return { refused: "fushid can't review this session's branch, so no PR step goes" };
    const r = await o.coding.mrReview(row.sessionId, t, { again: true });
    return r.ok ? r : { refused: r.text };
  };
  // An MR card names the branch, what it carries and its brief, and pins the commit it was made at.
  const mrContext = async (): Promise<MrContext | { refused: string }> => {
    if (!o.coding?.mrCard) return { refused: "fushid can't show this session's branch on a card" };
    const c = await o.coding.mrCard(row.sessionId);
    return c.ok ? { tip: c.tip, lines: c.lines } : { refused: c.text };
  };
  const led = (h: PublishHold): PublishHold => ("refused" in h ? h : { ...h, lead });
  /** The PR card's view of the branch, which must be the commit reviewed. */
  const reviewedContext = async (r: ReviewShown, t: string): Promise<MrContext | { refused: string }> => {
    const ctx = await mrContext();
    if ("refused" in ctx) return ctx;
    return ctx.tip === r.tip
      ? ctx
      : {
          refused: `The branch moved while FUSHI's reviewer read it: call ${t} again for the commit it holds now.`,
        };
  };
  switch (p) {
    case "draft_mr": {
      const no = await o.coding?.draftCheck?.(
        row.sessionId,
        typeof input.draft === "boolean" ? { draft: input.draft } : {},
      );
      if (no !== undefined) return { refused: no };
      const r = await review("draft_mr");
      if ("refused" in r) return r;
      if (!card && r.decision !== "blocking") return undefined;
      const ctx = await reviewedContext(r, "draft_mr");
      return "refused" in ctx ? ctx : led(draftMrHold(input, ctx, r));
    }
    case "update_mr": {
      if (!o.coding?.updateMr) return { refused: "fushid can't change this session's PR" };
      const no = await o.coding.updateCheck?.(row.sessionId, {
        ...(typeof input.title === "string" ? { title: input.title } : {}),
        ...(typeof input.description === "string" ? { description: input.description } : {}),
        ...(typeof input.draft === "boolean" ? { draft: input.draft } : {}),
      });
      if (no !== undefined) return { refused: no };
      const r = await review("update_mr");
      if ("refused" in r) return r;
      if (!card && r.decision !== "blocking") return undefined;
      const ctx = await reviewedContext(r, "update_mr");
      return "refused" in ctx ? ctx : led(updateMrHold(input, ctx, r));
    }
    case "push_branch": {
      if (!o.coding?.pushCard || coding?.layout !== "clone")
        return { refused: "fushid can't push this session's branch" };
      const pushCard = o.coding.pushCard;
      const plan = (part?: PushReviewPart) =>
        pushCard(row.sessionId, {
          widen: input.widen,
          why: input.why,
          card: readsHome,
          ...(marked !== undefined ? { marked } : {}),
          ...(part ? { review: part } : {}),
        });
      const first = await plan();
      if (!first.ok) return pushHold(first);
      // Clean writers step 5 (independent review): while the PR is open, a push changes what it shows, so it
      // is reviewed as a PR step is; its review joins the push's card, never a second one.
      const r = o.coding.pushReview ? await o.coding.pushReview(row.sessionId, { again: true }) : undefined;
      if (r === undefined) return pushHold(first);
      if (!r.ok) return { refused: r.text };
      if (!first.card && r.decision !== "blocking") return undefined;
      const second = await plan({ part: r.card ?? REVIEW_CLEAN_LINE, blocking: r.decision === "blocking" });
      if (second.ok && second.card && second.tip !== r.tip)
        return { refused: "The branch moved while FUSHI's reviewer read it: call push_branch again." };
      return pushHold(second, r);
    }
  }
}

/** A tool response's text, as the runtime gave it (a string, or MCP content blocks). */
function resultText(response: unknown): string {
  if (typeof response === "string") return response;
  const content = (response as { content?: unknown } | undefined)?.content ?? response;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) =>
      typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string"
        ? (c as { text: string }).text
        : "",
    )
    .join("\n");
}
