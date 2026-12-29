// fushid's composition root: builds every component once, in dependency order, so each one is handed what
// it needs already built. Where a component has to reach one built after it, it goes through a small
// interface instead of a variable assigned later:
//
//   - the lifecycle's state (LifecycleState) is built first and read by the audit log, the sessions, the
//     router's model and the console's `daemon.status`; the Daemon, built last, is its only writer;
//   - the running chat adapter is a slot (LiveAdapter) the adapter spec fills when the Daemon starts it;
//   - upward calls are notices and questions (./notices.ts): the config loader's refused ACL edit (the
//     owner's DM hears it), a decided memory approval (the session manager), FUSHI's own sent messages
//     (the router); `secrets.set` asks the Daemon to reload, a session's "misrouted" asks the router.
//
// Steps: (1) state, audit and the adapter slot; (2) the outbox (T9), fushid's sends and the owner's DM; (3) approvals,
// persona memory, the session manager and the router (T6, T7); (4) the console (T2); (5) the controls
// card, the intake and the history read (T5); (6) the adapter spec, from the module map's configured adapter;
// (7) the lifecycle (T3). The chat adapters and the runtime come from the static module map in the options
// (genericity §4.0): fushid's entry point passes the built-in one (./modules.ts), tests their own.
import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { userLevelState, userLevelToolsAllowed } from "../core/acl/userlevel.ts";
import { AlertPoll } from "../core/adapter/alertpoll.ts";
import { awayLine, startBackfill } from "../core/adapter/backfill.ts";
import { ChatLog } from "../core/adapter/chatlog.ts";
import type { AdapterModule, ChatAdapter as ChatPlatformAdapter } from "../core/adapter/contract.ts";
import { ControlsCard } from "../core/adapter/controls.ts";
import { ImageReader } from "../core/adapter/images.ts";
import { ImageSender } from "../core/adapter/imagesend.ts";
import { platformImageTool, platformSvgTool, sandboxedRunner } from "../core/adapter/imagetool.ts";
import { Intake, unwiredHandlers } from "../core/adapter/intake.ts";
import {
  ChatOut,
  chatSendAudit,
  checkBeforeSend,
  SEND_MEMBERSHIP_MAX_AGE_MS,
} from "../core/adapter/membership.ts";
import { OwnerDm } from "../core/adapter/owner.ts";
import { RegistryAdapterStore } from "../core/adapter/store.ts";
import { BriefWriter } from "../core/approvals/brief-writer.ts";
import { ApprovalDesk, Approvals, OsNotifier, redactor } from "../core/approvals/index.ts";
import { type AuditEntry, AuditLog } from "../core/audit/index.ts";
import { auditNotices, type OnceNotices } from "../core/audit/once.ts";
import { OwnerCommandHandler, type VoiceSettings } from "../core/commands/index.ts";
import { type LoadedConfig, type Paths, PersonaConfigSource } from "../core/config/load.ts";
import { ConfigRequests, RESTART_DELAY_S } from "../core/config/requests.ts";
import {
  type Acl,
  internalHostsKey,
  type PersonaConfig,
  type RepoRegistry,
  type ResolvedRepo,
  renamedConfigKeys,
} from "../core/config/schema.ts";
import {
  type ConfigChangeRecord,
  ConfigTrial,
  changeLabel,
  changeOnTrial,
  changeRecordFile,
  clearChangeRecord,
  readChangeRecord,
} from "../core/config/trial.ts";
import { setPersonaConfig } from "../core/config/write.ts";
import { EvalCards, EvalStore, evalControl, Recorder } from "../core/evals/index.ts";
import { WriteGrants } from "../core/grants/index.ts";
import { KnowledgeAccess } from "../core/knowledge/access.ts";
import { AliasIndex } from "../core/knowledge/aliases.ts";
import { visible } from "../core/knowledge/library.ts";
import { KnowledgeMarks } from "../core/knowledge/marks.ts";
import { KnowledgeRefs } from "../core/knowledge/refs.ts";
import type { RepoGit } from "../core/knowledge/reporead.ts";
import { ServiceHints, ServiceIndex } from "../core/knowledge/services.ts";
import { openDenialStream, ReaderRecord, sweepLeftoverStreams } from "../core/manifests/denials.ts";
import { runTool } from "../core/manifests/run.ts";
import type { ToolSpec } from "../core/manifests/schema.ts";
import { reportLines, UsageReports } from "../core/metrics/index.ts";
import { HostAccess } from "../core/network/access.ts";
import { floorNote } from "../core/network/hosts.ts";
import { HostReachability } from "../core/network/reachability.ts";
import { commitHeldPack, type PackGit, realPackGit } from "../core/packs/commit.ts";
import { PackEditor } from "../core/packs/editor.ts";
import {
  AlertPersons,
  BUNDLED_PACKS,
  bundledPacksDir,
  catalogueLines,
  LockSource,
  linkSkills,
  loadPacks,
  materialise,
  type PackLoad,
  Policy,
  packNotice,
  packTopicPolicy,
  REPO_PLUGIN,
  readSnapshot,
  realSourceGit,
  repoSnapshotDir,
  SkillManager,
  SkillRequests,
  SkillSets,
  SkillSources,
  type SnapshotInfo,
  type SourceGit,
  showLines,
  skillsConsole,
  skillsLines,
  skillsStatus,
  ToolFingerprints,
  ToolHealth,
  taintNotice,
  taintReport,
  unversionedPackLine,
} from "../core/packs/index.ts";
import {
  type HelpRunner,
  helpRunner,
  PackRequests,
  packRecordKey,
  type SelfCheckRunner,
  selfCheckRunner,
} from "../core/packs/install.ts";
import { RefusalNotices } from "../core/packs/refusal-notice.ts";
import { sourceLimits } from "../core/packs/source-dir.ts";
import { PeopleAccess, PeopleNotes } from "../core/people/index.ts";
import { resolvedProgram } from "../core/process/programs.ts";
import { ShellEnv } from "../core/process/shellenv.ts";
import { EventHub } from "../core/protocol/hub.ts";
import {
  type Db,
  fingerprint,
  fingerprintKey,
  getGroup,
  getSession,
  isStopped,
  listGroupRows,
  listSessions,
  liveGrants,
  MIGRATIONS,
  type OpenEvent,
  queuedForSession,
  recordAdapter,
  schemaFloor,
  setUnreact,
  stickerKnown,
} from "../core/registry/index.ts";
import {
  builtinIdentifiers,
  checkGroupText,
  compileIdentifiers,
  Outbox,
  outboxChatPort,
  outboxOut,
  SessionReads,
} from "../core/replychecks/index.ts";
import { type ResearchCardAsk, ResearchCards } from "../core/research/card.ts";
import { researchOffLine, researchReadiness, tellCompanyDomainsAliasOnce } from "../core/research/config.ts";
import { type ResearchAsk, Researcher } from "../core/research/researcher.ts";
import { ChatRouter, EpisodeRefresher, recordingChatPort } from "../core/routing/index.ts";
import { Scheduler } from "../core/scheduler/index.ts";
import { loadSecrets } from "../core/secrets/file.ts";
import { groupEntries, groupEntry, groupNote } from "../core/sessions/groups.ts";
import {
  approvalControl,
  memoryControl,
  PersonaMemory,
  SessionManager,
  type SessionSkills,
  sessionControl,
  sessionPlace,
  sessionStopHooks,
} from "../core/sessions/index.ts";
import { LeftoverCards } from "../core/sessions/leftovers.ts";
import { trustedFolders } from "../core/sessions/manager-env.ts";
import { keepWhenMarked, offers } from "../core/sessions/profile-registry.ts";
import { FUSHI_TOOLS } from "../core/sessions/profiles.ts";
import { TrustCards } from "../core/sessions/trust-this.ts";
import { FRAMES_TIMEOUT_MS, findFfmpeg, StickerFrames } from "../core/stickers/frames.ts";
import { StickerLibrary } from "../core/stickers/library.ts";
import { StickerUpdates } from "../core/stickers/update.ts";
import { TopicLinker } from "../core/topics/index.ts";
import type { TopicPolicy } from "../core/topics/policy.ts";
import { readRelease, type UpgradeState } from "../core/upgrade/files.ts";
import { Trial, trialExitCode } from "../core/upgrade/trial.ts";
import { downForSwitch, openUpgrade, takeShutdownWhy, Upgrades } from "../core/upgrade/upgrades.ts";
import { every } from "../core/util/timers.ts";
import {
  CloneBook,
  Clones,
  CodeHost,
  CodingDesk,
  checkRegistry,
  DiskGuard,
  gateCall,
  gateRefusal,
  platformSetupRunner,
  RepoSource,
  reportTreeRefusals,
  spawnGit,
  Trees,
  withGateNote,
} from "../core/workspace/index.ts";
import { gitRepoReader } from "../core/workspace/repo-reader.ts";
import { MrReviewer } from "../core/workspace/review.ts";
import { Workspace } from "../core/workspace/workspace.ts";
import type { WriterModel } from "../core/writers/model.ts";
import { adapterNames, type Modules, neverPassedOf, pickAdapter } from "./adapters.ts";
import { codingDmLine } from "./coding-lines.ts";
import { type Console, chatDirectory, reportControls, wireConsole } from "./console.ts";
import { evalRuns } from "./evals.ts";
import { checkLaunchAgent } from "./launchagent.ts";
import { type AdapterSpec, Daemon, LifecycleState } from "./lifecycle.ts";
import { LogRotator } from "./logs.ts";
import { type DaemonNotices, noLifecycle } from "./notices.ts";
import {
  type BeginOptions,
  Shutdown,
  type ShutdownOutcome,
  type ShutdownStep,
  sessionsDeadline,
} from "./shutdown.ts";
import { programCheck, toolHostCheck } from "./status.ts";
import { GITHUB_TOKEN_SECRET, type GitHubPlace, prepareRunner, releasesFor } from "./upgrade.ts";

export interface ComposeOptions {
  /** The chat adapters and the runtime (./adapters.ts): fushid's built-in map (./modules.ts), or a test's. */
  modules: Modules;
  paths: Paths;
  config: LoadedConfig;
  db: Db;
  notices: DaemonNotices;
  /** Messages sent before this are listed, never answered, even when the platform redelivers them live. */
  startedAt: Date;
  log: (message: string) => void;
  /** T16: the checkout's commit, for `daemon.status`. */
  commit?: string;
  /** The release fushid runs (`v0.3.0`) or `dev <commit>`, for `daemon.status`. */
  version?: string;
  /**
   * The folder fushid's code runs from (its slot): with it, a start from an upgrade's `next` runs on trial
   * (upgrade walkthrough §2.7). Tests may shorten the trial's clocks.
   */
  slot?: { root: string; via?: "next" | "current"; confirmMs?: number; giveUpMs?: number };
  /** Tests only: a fake GitHub's origins for upgrades, in place of api.github.com and codeload.github.com. */
  github?: GitHubPlace;
  /** Tests only: an in-memory SourceGit for knowledge reads and skill sources, in place of real git. */
  sourceGit?: SourceGit;
  /** Tests only: stand-in for `SessionManagerOptions.killGroup` (skips the start's OS process-table sweep). */
  killGroup?: (pgid: number) => boolean;
  /** What opening the registry did (a backup, a newer registry run on): audited at start. */
  opened?: readonly OpenEvent[];
  /** T16: capture the owner's login-shell environment for sessions (fushid only; tests leave it off). */
  shellEnv?: boolean;
  /** T16: rotate `logs/fushid.{out,err}.log` (fushid only). */
  rotateLogs?: boolean;
  /**
   * CLI version drift: check the programs pack tools run (hash and version probe) at each pack load and
   * hourly (fushid only; tests leave it off and call `daemon.programCheck`).
   */
  checkPrograms?: boolean;
  /**
   * At start, resolve the programs fushid runs by name (git, tar) once and log where, and ask launchd
   * whether fushid's own LaunchAgent is disabled, telling the owner if so (fushid only; tests leave it off).
   */
  startChecks?: boolean;
  /** T16: called once a shutdown ends (fushid exits with the code); 130 on a second signal. */
  exit?: (code: number, outcome?: ShutdownOutcome) => void;
  /** T16: the shutdown's hard deadline; default 15 s. */
  shutdownDeadlineMs?: number;
  /**
   * T17 G5: the clock of every component built here that keeps one (default the wall clock); `Date.now()`
   * stays where code only measures durations.
   */
  now?: () => Date;
}

export interface Fushid {
  daemon: Daemon;
  console: Console;
  /** T16: the clean shutdown (`daemon.shutdown`, SIGTERM, SIGINT): begun once, within its deadline. */
  stopper: Shutdown;
  /** Begins the clean shutdown (or joins the one running): see `shutdownSteps` for the order. */
  shutdown(by?: string, options?: BeginOptions): Promise<ShutdownOutcome>;
  /** Skills and packs: re-reads the packs now if a pack, the lock or the list changed (the 15 s watch). */
  watchPacks(): void;
  /** The exit code to use: an unpromoted trial never exits 0 but for the owner's shutdown (trial.ts). */
  exitCode(code: number): number;
}

/**
 * A start compose refuses before building anything: the configured adapter isn't in the module map, or the
 * registry records another one. fushid exits as for any refused start (78).
 */
export class StartRefused extends Error {
  override name = "StartRefused";
}

/** Why a start on `active` is refused on a registry that records `recorded`, and what fixes it. */
function adapterMismatch(
  recorded: string,
  active: string,
  o: Pick<ComposeOptions, "config" | "modules">,
): string {
  const set = o.config.persona.adapter;
  const why = `its internal IDs wouldn't resolve (switching adapters isn't supported yet)`;
  const fix = `set \`adapter: ${recorded}\` in config.yaml`;
  if (set === undefined)
    return `the registry belongs to the ${recorded} adapter and config.yaml sets no \`adapter:\`, so this build's default, ${active}, applied: ${why}. To start, ${fix}`;
  const orDefault = o.modules.defaultAdapter === recorded ? ", or remove the key to use the default" : "";
  return `the registry belongs to the ${recorded} adapter and config.yaml sets \`adapter: ${set}\`: ${why}. To start, ${fix}${orDefault}`;
}

/** The running chat adapter: set while the lifecycle has it started, cleared when it stops. */
export class LiveAdapter {
  #current: ChatPlatformAdapter | undefined;
  readonly current = (): ChatPlatformAdapter | undefined => this.#current;

  set(adapter: ChatPlatformAdapter): void {
    this.#current = adapter;
  }

  clear(): void {
    this.#current = undefined;
  }
}

/** What every step reads: built in step 1. */
interface Base extends ComposeOptions {
  /** The active adapter (config.yaml's `adapter:`, or the map's default). */
  adapter: AdapterModule;
  /** Every adapter name in the map: the prefixes an internal ID may carry. */
  adapterNames: readonly string[];
  /** Names never passed to a child: FUSHI's own and every adapter module's. */
  neverPassed: readonly RegExp[];
  lifecycle: LifecycleState;
  audit: AuditLog;
  /**
   * The owner's notices about standing problems (a mapping's warnings, a doc unavailable, the taint config,
   * the network floor) and the packs' start report, told once per distinct content across restarts
   * (src/core/audit/once.ts).
   */
  onceNotices: OnceNotices;
  live: LiveAdapter;
  acl: () => Acl;
  /** `/fushi voice` and `/fushi stickers` (config.yaml's `voice`), kept in memory. */
  voice: VoiceSettings;
  /** The owner's people notes (`people.yaml`). */
  people: PeopleNotes;
  /** The persona config, re-read when config.yaml changes (live keys only). */
  personaLive: PersonaConfigSource;
  /** T16: the owner's login-shell environment for sessions, when fushid captures it. */
  shell: ShellEnv | undefined;
  /** Upgrades (src/core/upgrade), built after the sessions: the start hold's reason and its DM line. */
  upgradeLate: {
    hold?: () => string | undefined;
    startHeld?: (sessionId: string) => void;
    heldBrief?: (briefId: string) => void;
  };
}

/** config.yaml's `voice` keys as loaded, changed by the owner's commands (written first, then kept). */
/** The owner's PATH as an owner session gets it (their shell's), for the runner's write deny. */
function ownerPathOf(shell: ShellEnv | undefined): string | undefined {
  return shell?.forSession("owner", { outside: false })?.env.PATH;
}

function voiceSettings(file: string, initial: { on: boolean; stickers: boolean }): VoiceSettings {
  const now = { ...initial };
  return {
    get: () => ({ ...now }),
    set: (key, value) => {
      setPersonaConfig(file, ["voice", key], value);
      now[key] = value;
    },
  };
}

/** Builds fushid without starting anything: `daemon.start()` does that. */
export function compose(o: ComposeOptions): Fushid {
  // 0. The adapter: the configured one must be in the map, and the registry must record it (recorded here at
  // the first start), since every internal ID it holds names that adapter.
  const pick = pickAdapter(o.modules, o.config.persona.adapter);
  if (!pick.ok) throw new StartRefused(pick.reason);
  const recorded = recordAdapter(o.db, pick.module.name);
  if (!recorded.ok) throw new StartRefused(adapterMismatch(recorded.recorded, pick.module.name, o));
  // 1. The lifecycle's state, the audit log (redacting the loaded secrets) and the running adapter's slot.
  const lifecycle = new LifecycleState();
  const audit0 = new AuditLog(o.db, {
    ...(o.now ? { now: o.now } : {}),
    secretValues: () => lifecycle.secrets.values(),
  });
  const base: Base = {
    ...o,
    adapter: pick.module,
    adapterNames: adapterNames(o.modules),
    neverPassed: neverPassedOf(o.modules),
    lifecycle,
    audit: audit0,
    onceNotices: auditNotices(o.db, audit0),
    upgradeLate: {},
    live: new LiveAdapter(),
    acl: () => o.config.aclSource.current(),
    voice: voiceSettings(o.paths.personaConfigFile, o.config.persona.voice),
    people: new PeopleNotes({
      ...(o.now ? { now: o.now } : {}),
      file: join(o.paths.personaDir, "people.yaml"),
      db: o.db,
      audit: audit0,
    }),
    personaLive: new PersonaConfigSource(o.paths.personaConfigFile, o.config.persona, (err) =>
      o.log(`persona config: ${err.message}; the last good one stays`),
    ),
    shell: undefined,
  };
  const { db, notices, audit, live, acl, log } = base;
  // T16 Q7: sessions start from the owner's login shell, filtered; `process.*` in config.yaml read live.
  if (o.shellEnv) {
    base.shell = new ShellEnv({
      config: () => base.personaLive.current().process,
      pass: () => base.personaLive.current().sessions.env.pass,
      secrets: () => lifecycle.secrets,
      neverPassed: base.neverPassed,
      notify: (text) => notices.publish("owner.notice", { text }),
      log,
    });
    void base.shell.start();
  }
  // T16 Q4: fushid rotates the files launchd writes its output to; sizes read live.
  const rotator = o.rotateLogs
    ? new LogRotator({ dir: o.paths.logsDir, limits: () => base.personaLive.current().logs, log })
    : undefined;
  rotator?.start();

  // 2. Every send is an outbox row (T9) in front of ChatOut (the form fallback and the membership check).
  // Every notice to the owner (the controls card; T18's stopped confirmation and arrived-while-away
  // summary, T10's approval cards) goes through OwnerDm as an `owner_notice`, which a stop doesn't drop:
  // to the owner's ID until the owner's DM is recorded.
  const chatOut = new ChatOut({
    adapter: live.current,
    acl,
    ...chatSendAudit(audit),
    onCardFailed: (chatId, op, reason) =>
      audit.write({ actor: "fushid", kind: "card.op", decision: "failed", reason, refs: { chatId, op } }),
  });
  const outbox = new Outbox({
    ...(o.now ? { now: o.now } : {}),
    db,
    out: chatOut,
    audit,
    resendWithinMs: () => o.config.persona.replies.resendWithinMinutes * 60_000,
    notifyOwner: (text) => notices.publish("owner.notice", { text }),
    log,
  });
  const ownerNotices = outboxOut(outbox, "owner_notice");
  const ownerDm = new OwnerDm({
    ...(o.now ? { now: o.now } : {}),
    db,
    adapter: live.current,
    out: ownerNotices,
    acl,
    audit,
    log,
  });
  notices.on("owner.notice", ({ text }) => void ownerDm.send({ form: "text", text }));
  if (o.startChecks) {
    // The programs fushid runs itself, outside any sandbox: resolved once, now (src/core/process/programs.ts).
    log(`programs: ${["git", "tar"].map((n) => `${n} ${resolvedProgram(n) ?? "not found"}`).join(", ")}`);
    // A disabled LaunchAgent: launchd wouldn't start fushid after the next login.
    if (process.platform === "darwin")
      void checkLaunchAgent({
        persona: o.paths.persona,
        uid: process.getuid?.() ?? 0,
        once: base.onceNotices,
        tell: (text) => notices.publish("owner.notice", { text }),
        log,
      }).catch((err: unknown) => log(`launchagent: not checked: ${(err as Error).message}`));
  }
  notices.on("acl.refused", ({ message }) => {
    void ownerDm.send({
      form: "text",
      text: `An ACL edit was refused; the last good ACL stays in force.\n${message.slice(0, 500)}`,
    });
  });

  // 3. Sessions and routing, on the console's event hub.
  const hub = new EventHub(db, o.now ? { now: o.now } : {});
  // FUSHI's own config, through FUSHI (config-requests walkthrough): filled once the trial and the shutdown
  // exist below.
  const configHooks: ConfigHooks = {};
  const s = sessionsAndRouting(base, hub, outbox, ownerDm, chatOut, ownerNotices, configHooks);

  // 4. The console: `daemon.status` reads the lifecycle's state; `secrets.set` asks the Daemon to reload.
  // The trial (upgrade walkthrough §2.7): a start from `next` promotes itself after a minute connected, or
  // gives up and restarts onto `current`.
  const trial = o.slot
    ? new Trial({
        home: o.paths.home,
        appDir: o.paths.appDir,
        root: o.slot.root,
        commit: o.commit,
        ...(o.slot.via ? { via: o.slot.via } : {}),
        ...(o.slot.confirmMs !== undefined ? { confirmMs: o.slot.confirmMs } : {}),
        ...(o.slot.giveUpMs !== undefined ? { giveUpMs: o.slot.giveUpMs } : {}),
        ...(o.now ? { now: o.now } : {}),
        promoted: (st) => {
          audit.write({
            actor: "fushid",
            kind: "upgrade.promoted",
            decision: "done",
            refs: { id: st.id, to: st.to.tag, ...(st.downMs !== undefined ? { downMs: st.downMs } : {}) },
          });
          consoleSide.reporter.changed();
          upgradeHooks.promoted?.(st);
        },
        gaveUp: (st) => {
          audit.write({
            actor: "fushid",
            kind: "upgrade.result",
            decision: "not_confirmed",
            refs: { id: st.id, to: st.to.tag },
            ...(st.reason ? { reason: st.reason } : {}),
          });
          void stopper.begin("trial", { restart: true, refs: { id: st.id } });
        },
        log,
      })
    : undefined;
  /** Filled by the upgrades (src/core/upgrade): what the trial's promotion reports. */
  const upgradeHooks: { promoted?: (st: UpgradeState) => void } = {};
  // A config change on trial (config-requests walkthrough §2.4): it holds after a minute connected, else the
  // old file goes back and fushid restarts. A rolled-back change is told to the owner once the chat is up.
  const changeFile = changeRecordFile(o.paths.personaDir);
  const configFileName = (r: ConfigChangeRecord) => changeLabel(r);
  // A pack update from a source in a git checkout is committed there once it holds (owner decision 2026-12-12).
  const packGit = realPackGit({ secrets: () => lifecycle.secrets });
  const configTrial = new ConfigTrial({
    recordFile: changeFile,
    ...(o.now ? { now: o.now } : {}),
    confirmed: (r) => {
      audit.write({
        actor: "fushid",
        kind: "config.request",
        decision: "confirmed",
        refs: { id: r.id, file: r.target, approvalId: r.approvalId },
      });
      void commitHeldPack(r, { git: packGit, audit, log })
        .then((committed) =>
          ownerDm.send({
            form: "text",
            text: `Your ${configFileName(r)} change is in effect (FUSHI came back healthy with it): ${r.summary}${committed ? `\n${committed}` : ""}`,
          }),
        )
        .catch((err: unknown) => log(`config: telling the change took failed: ${(err as Error).message}`));
    },
    gaveUp: (r) => {
      audit.write({
        actor: "fushid",
        kind: "config.request",
        decision: r.state,
        refs: { id: r.id, file: r.target, approvalId: r.approvalId },
      });
      void stopper.begin("config", { restart: true, refs: { id: r.id } });
    },
    // Never written, or edited meanwhile, found at the trial's start or at its confirm: the owner hears it now.
    ended: (r) => {
      audit.write({
        actor: "fushid",
        kind: "config.request",
        decision: r.state,
        refs: { id: r.id, file: r.target, approvalId: r.approvalId },
      });
      tellEnded(r);
    },
    log,
  });
  let endTold = false;
  /**
   * A change that ended without holding (rolled back at start or by the last fushid's trial, never written,
   * edited meanwhile): the owner hears it once, then its record goes.
   */
  const tellEnded = (given?: ConfigChangeRecord) => {
    if (endTold) return;
    const r = given ?? readChangeRecord(changeFile);
    if (r === undefined || r.state === "applied") return;
    endTold = true;
    const name = configFileName(r);
    const pack = r.target === "pack";
    const told =
      r.state === "rollback_failed"
        ? `Your ${name} change (${r.summary}) ended its trial (${r.reason ?? "FUSHI didn't come back healthy with it"}), and the old version could NOT be put back: ${r.failed ?? "the restore failed"}. Put it back by hand, then restart FUSHI.`
        : r.state === "rolled_back"
          ? `Your ${name} change (${r.summary}) was rolled back: ${r.reason ?? "FUSHI didn't come back healthy with it"}. ${pack ? "The pack's folder holds the old version again (checked by its hash)." : "The file is as it was before the change."}${r.rejected ? ` ${pack ? "The rejected version" : "Anything written to it during the trial, the change included, went with it: that version"} is kept as ${r.rejected}.` : ""}`
          : r.state === "not_written"
            ? `Your ${name} change (${r.summary}) never took effect: the file is still the one before it (${r.reason ?? "it was never written"}). Ask again if you still want it.`
            : `Your ${name} change (${r.summary}) ended its trial without a check: ${r.reason ?? "the file was changed again meanwhile"}.`;
    // A pack change's edit in its source folder: undone with it, or why not (owner decision 2026-12-11).
    const text = r.sourceUndo ? `${told} ${r.sourceUndo}` : told;
    audit.write({
      actor: "fushid",
      kind: "config.request",
      decision: `${r.state}_told`,
      refs: { id: r.id, file: r.target, approvalId: r.approvalId },
    });
    void ownerDm
      .send({ form: "text", text })
      .then(() => clearChangeRecord(changeFile))
      .catch((err: unknown) => log(`config: telling the change's end failed: ${(err as Error).message}`));
  };
  const consoleSide = wireConsole({
    paths: o.paths,
    db,
    serverVersion: pkg.version,
    // Old config.yaml key names, still read (`fushi doctor` says to rename them): the file as it is now, so a
    // `fushi config migrate` while fushid runs clears it.
    configRenamed: () => renamedConfigKeys(base.personaLive.current()),
    ...(o.commit ? { commit: o.commit } : {}),
    ...(o.version ? { version: o.version } : {}),
    ...(trial ? { trial: () => trial.active() } : {}),
    upgrade: () => upgrades.openState(),
    releaseCheck: () => upgrades.releaseCheck(),
    releases: {
      fetch: async () => {
        const r = upgrades.releases();
        if (typeof r === "string") return { ok: false, text: `No releases: ${r}.` };
        const f = await r.fetch();
        await upgrades.refreshReleaseCheck();
        return {
          ok: f.ok,
          text: f.ok
            ? `scanned ${r.repo} on GitHub${f.moved.length > 0 ? `; moved and refused: ${f.moved.map((m) => m.tag).join(", ")}` : ""}.`
            : `couldn't scan GitHub: ${f.reason ?? "?"}.`,
        };
      },
    },
    shutdown: {
      active: () => stopper.active(),
      request: (by, options) => stopper.request(by, options?.restart ? { restart: true } : {}),
    },
    ...(base.shell ? { env: () => base.shell?.report() as ReturnType<ShellEnv["report"]> } : {}),
    // Whether pack tools' hosts answer from this machine: `fushi doctor` asks now, `daemon.status` has the last.
    hostCheck: async () => toolHostCheck(await s.reachability.checkTools(s.packs.load.tools)),
    toolHosts: () => {
      const last = s.reachability.last();
      return last ? toolHostCheck(last) : undefined;
    },
    // CLI version drift: `fushi doctor` asks for a check now, `daemon.status` has the last.
    programCheck: async () => programCheck(await s.packs.programs.checkNow()),
    programs: () => {
      const last = s.packs.programs.last();
      return last ? programCheck(last) : undefined;
    },
    // Tool health: each loaded tool's verdict, FUSHI's words (`fushi doctor` warns on a tool out of service).
    toolHealth: () => s.packs.health.report({ all: true }).map((r) => ({ ...r })),
    toolCapture: () => s.packs.health.captureReport(),
    hub,
    lifecycle,
    secretsChanged: () => notices.ask("secrets.changed", {}, noLifecycle),
    audit,
    startedAt: o.startedAt,
    log,
    // Safeguards §5: whether `research` is offered (`fushi doctor` warns when it isn't).
    ...(s.research ? { research: () => s.research } : {}),
    // T14: what loaded at start, for `daemon.status` (`fushi status`).
    packs: () => ({
      loaded: s.packs.load.packs.map((p) => ({
        name: p.name,
        version: p.version,
        tools: p.tools.length,
        skills: p.skills.length,
        docs: p.docs,
        alertSources: p.alertSources,
      })),
      refused: s.packs.load.refused.map((r) => ({ name: r.name, reason: r.reason })),
    }),
    // Safeguards §4: the owner's taint overrides, active and not (`fushi doctor`).
    taint: () => s.packs.taint(),
    stopHooks: sessionStopHooks(s.sessions, s.scheduler, s.packs.health),
    // Skills and packs: `fushi skills`.
    skills: async () => ({ ...(await skillsOf(s)), lines: s.skillSources.sourceLines() }),
    skillsManage: skillsConsole(s.skillManager, (id) => s.skillSources.watching(id)),
    // T19: `fushi stats`.
    // Repo clones: `fushi repos`, `fushi repos fetch`.
    repos: {
      list: async () => {
        const rows = (await s.clones.list()).map((r) => {
          const why = s.repos.refused().find((x) => x.repo === r.id)?.reason;
          return why ? { ...r, readOnly: why } : r;
        });
        return { repos: rows, lines: s.clones.lines(rows) };
      },
      fetch: async (id, by) => (s.repos.get(id) ? s.clones.fetchNow(id, by) : undefined),
    },
    stats: (p) => {
      const r = s.usageReports.current(p.last === true);
      return { ...r, lines: reportLines(r, p.last ? "Last week" : "This week so far") };
    },
    // T17: `fushi eval list|show|cause|delete|forget`.
    evals: evalControl({
      store: s.evalStore,
      cards: s.evalCards,
      audit,
      recording: s.evalsRecording,
      runs: s.evals,
      tools: () => s.packs.load.tools,
      repos: () => s.repos.current(),
      // `fushi eval fill`: a live case's recorded gaps through the real runner, the owner's own act.
      fill: {
        store: s.evalStore,
        tools: () => s.packs.load.tools,
        repos: () => s.repos.current(),
        audit,
        runTool,
        runOptions: () => ({
          secrets: lifecycle.secrets,
          homes: { home: homedir(), fushiHome: o.paths.home },
          ownerPath: ownerPathOf(base.shell),
          log,
        }),
      },
      ...(o.now ? { now: o.now } : {}),
    }),
    ports: {
      sessions: sessionControl(s.sessions),
      memory: memoryControl(s.memory),
      approvals: approvalControl(s.approvals),
      // T15: the chats the `fushi` command names (`chats.list`, and `chatName` on results).
      chats: chatDirectory({ acl, db, ownerDmChatId: () => ownerDm.chatId() }),
      jobs: s.scheduler.control(),
      logins: s.scheduler.loginControl(),
    },
  });
  // T13: a start ticks the scheduler at once (nothing skipped while stopped is caught up).
  consoleSide.killSwitch.onChange((state) => {
    s.scheduler.killSwitchChanged(state);
    s.clones.killSwitch(state.stopped);
    // Setup (coordinator §2.9): a running setup step is killed; its card says so.
    s.coding.killSwitch(state.stopped);
    // T17: the kill switch stops an eval run (it ends `stopped`, with a partial report).
    if (state.stopped) s.evals.stop();
    // Trust this (owner decision 2026-12-12): a stop cancels every pending card.
    if (state.stopped) s.trustCards.stopped();
  });

  // 5. The controls card (Stop/Start: the owner's verified click is the kill switch), the intake and the
  // history read. No card is posted before the sends held for the chat's first connection are out (a started
  // line from a limited start among them), so it lands below them.
  let heldSendsOut = false;
  /** The first connection's `resumeAtStart()`, which every later connection waits for too. */
  let resumed: Promise<void> | undefined;
  const card = new ControlsCard({
    ...(o.now ? { now: o.now } : {}),
    db,
    adapter: live.current,
    owner: ownerDm,
    out: ownerNotices,
    acl,
    view: () => {
      const st = consoleSide.status();
      // "waiting for you" counts every pending approval: held calls, group asks, briefs, memory writes.
      const activity = s.sessions.activity();
      return {
        // A shutdown edits the card to "Down" itself (its "controls card" step).
        state: st.state === "shutting_down" ? "running" : st.state,
        sessions: { ...activity, waiting: s.approvals.pending().length },
        ...(st.stoppedAt === undefined ? {} : { stoppedAt: st.stoppedAt }),
      };
    },
    audit,
    log,
    heldSendsOut: () => heldSendsOut,
  });
  const stopRenewing = card.renewEvery();
  // Turns starting, waiting, ending and warm processes closing change the card's counts.
  const offActivity = s.sessions.onActivity(() => card.changed());
  const offApprovals = s.approvals.listen({
    requested: () => card.changed(),
    resolved: () => card.changed(),
  });
  // The repeating timers, stopped together when new work stops.
  const timers: (() => void)[] = [];
  const repeat = (ms: number, fn: () => unknown) => void timers.push(every(ms, fn));
  // T10: expiry on the wall clock each minute (a timer can fire late after the machine slept). T17: the save
  // cards due (an incident episode quiet for the chat window) go, and open ones past 7 days expire.
  repeat(60_000, () => {
    s.desk.sweep();
    s.researchCards?.sweep();
    void s.evalCards.tick().catch((err: unknown) => log(`evals: tick: ${(err as Error).message}`));
  });
  // T11: archive, nudges, card and share expiry, hourly and at start; skipped while stopped. Never a delete.
  const topicSweep = () => {
    if (isStopped(db)) return;
    try {
      s.linker.sweep();
    } catch (err) {
      log(`topics: sweep failed: ${(err as Error).message}`);
    }
  };
  // T17: unsaved eval recordings past their 14 days go on the same hourly sweep (stopped or not).
  const hourly = () => {
    s.recorder.sweep();
    topicSweep();
  };
  repeat(60 * 60_000, hourly);
  hourly();
  // T12: the disk guard and the MR watch each minute (a wake checks every MR once), the idle sweep hourly,
  // and at start the worktree rows reconciled (only recorded ones are touched).
  repeat(
    60_000,
    () => void s.coding.tick().catch((err: unknown) => log(`coding: tick: ${(err as Error).message}`)),
  );
  repeat(
    60 * 60_000,
    () => void s.coding.sweep().catch((err: unknown) => log(`coding: sweep: ${(err as Error).message}`)),
  );
  void s.coding.reconcile().catch((err: unknown) => log(`coding: reconcile: ${(err as Error).message}`));
  // Repo clones: reconciled at start (half clones deleted, stray keep refs dropped, every repo due a fetch),
  // then each minute: first clones, the scheduled fetch, removals; the kill switch stops them.
  repeat(
    60_000,
    () => void s.clones.tick().catch((err: unknown) => log(`clones: tick: ${(err as Error).message}`)),
  );
  void s.clones
    .reconcile()
    .then(() => s.clones.tick())
    .catch((err: unknown) => log(`clones: start: ${(err as Error).message}`));
  // Skills and packs: packs, the lock and the list re-read when they change (no restart); every pinned
  // snapshot written at start (then the packs reload so `{source:}` resolves), and the update check hourly.
  repeat(15_000, () => s.packs.watch());
  // CLI version drift: the tools' programs checked hourly too (an update outside FUSHI changes no pack).
  if (o.checkPrograms) repeat(60 * 60_000, () => s.packs.programs.tick());
  // Knowledge §2.8: docs read from repos and the service index follow each repo's read commit (a fetch,
  // a clone becoming ready): checked each minute, and once at start.
  const knowledgeTick = () => {
    void s.packs.access
      .prepare()
      .catch((err: unknown) => log(`knowledge: refresh: ${(err as Error).message}`));
    void s.serviceIndex
      .refresh(true)
      .catch((err: unknown) => log(`services: refresh: ${(err as Error).message}`));
    void s.argAliases
      .refresh(true)
      .catch((err: unknown) => log(`aliases: refresh: ${(err as Error).message}`));
  };
  repeat(60_000, knowledgeTick);
  knowledgeTick();
  repeat(
    60 * 60_000,
    () => void s.skillSources.tick().catch((err: unknown) => log(`skills: tick: ${(err as Error).message}`)),
  );
  void s.skillSources
    .ensurePinned()
    .then((problems) => {
      if (problems.length > 0)
        void ownerDm.send({
          form: "text",
          text: `Some pinned skills sources have no snapshot, so their skills and tools are left out: ${problems.join("; ").slice(0, 800)}`,
        });
      s.packs.reload();
      return s.skillSources.tick();
    })
    .catch((err: unknown) => log(`skills: start: ${(err as Error).message}`));
  const handlers = unwiredHandlers(log);
  // T10: an approval card's click (owner-only, token redeemed) decides it.
  handlers.approvals = { decide: (i) => s.desk.click(i) };
  // T6: intake hands the router every allowed message.
  handlers.router = s.router;
  // T18: the owner's commands, the controls card's Stop and Start, setup and Stop card clicks, the group
  // events and the away list. A pick from the away list goes back through the intake (decided again).
  // Upgrades (upgrade walkthrough §2): `/fushi upgrade` and `/fushi status`, the drain and its hold, the
  // switch, the reports at start.
  const liveRelease = readRelease(o.slot?.root ?? "");
  const upgrades = new Upgrades({
    ...(o.now ? { now: o.now } : {}),
    db,
    audit,
    home: o.paths.home,
    appDir: o.paths.appDir,
    live: {
      root: o.slot?.root ?? "",
      commit: liveRelease?.commit ?? o.commit ?? "unknown",
      version: o.version ?? "unknown",
      ...(liveRelease?.tag && /^v\d+\.\d+\.\d+/.test(liveRelease.tag) ? { tag: liveRelease.tag } : {}),
    },
    schema: () => ({ code: MIGRATIONS.length, floor: schemaFloor(db) }),
    releases: releasesFor({
      db,
      home: o.paths.home,
      repo: () => base.personaLive.current().upgrade.github,
      token: () => lifecycle.secrets.get(GITHUB_TOKEN_SECRET),
      ...(o.github ? { place: o.github } : {}),
      audit,
      ...(o.now ? { now: o.now } : {}),
    }),
    prepare: prepareRunner({
      root: o.slot?.root ?? "",
      paths: o.paths,
      repo: () => base.personaLive.current().upgrade.github,
      token: () => lifecycle.secrets.get(GITHUB_TOKEN_SECRET),
      ...(o.github ? { place: o.github } : {}),
      minFreeGiB: () => base.personaLive.current().coding.diskPauseGiB,
    }),
    staleConfig: () =>
      base.personaLive.current().upgrade.repo !== undefined
        ? "Note: `upgrade.repo` in config.yaml isn't used any more (releases come from GitHub, `upgrade.github`); remove it."
        : undefined,
    sessions: s.sessions,
    starter: s.coding,
    scheduler: s.scheduler,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    restart: (refs) => void stopper.begin("upgrade", { restart: true, refs }),
    daemon: () => ({ state: consoleSide.status().state, startedAt: o.startedAt }),
    onTrial: () => trial?.active() ?? false,
    configPending: () =>
      changeOnTrial(changeFile)
        ? "A config change is on trial (it holds about a minute after FUSHI is back). Try the upgrade after."
        : undefined,
    logDir: join(o.paths.logsDir, "upgrade"),
    log,
  });
  base.upgradeLate.hold = () => upgrades.holdReason();
  base.upgradeLate.heldBrief = (briefId) => void upgrades.heldBrief(briefId);
  base.upgradeLate.startHeld = (sessionId) => {
    const row = getSession(db, sessionId);
    void upgrades.held(row ? sessionPlace(row) : "a coding session");
  };
  upgradeHooks.promoted = (st) => void upgrades.promoted(st);
  consoleSide.killSwitch.onChange((st) => {
    if (st.stopped) void upgrades.stopped();
  });
  // The allowlisted groups as `post_to_group` and `/fushi send` name them: the ACL handle and the name from
  // the groups table (as the chat shows it).
  const postGroups = () =>
    acl().chats.map((c) => {
      const name = getGroup(db, c.id)?.name || undefined;
      return {
        chatId: c.id,
        kind: c.kind,
        ...(name ? { name } : {}),
        ...(c.handle ? { handle: c.handle } : {}),
      };
    });
  const commands = new OwnerCommandHandler({
    ...(o.now ? { now: o.now } : {}),
    db,
    audit,
    acl,
    aclFile: o.paths.aclFile,
    adapters: base.adapterNames,
    adapter: live.current,
    owner: ownerDm,
    out: ownerNotices,
    // A kill-switch start posts a fresh controls card after its started line, as a fushid start does.
    controls: card,
    // ✅ on the command where it was given: fushid's own (out while stopped, and in post_only groups as
    // the answer to the owner's instruction); never taken off again by a turn's end or a stop.
    ack: (chatId, messageId) =>
      void outbox
        .send(
          { kind: "chat", chatId },
          { form: "ack", on: messageId, signal: "done" },
          { origin: "owner_notice", ownerInstructed: true },
        )
        .then((r) => {
          if (r.outboxId !== undefined) setUnreact(db, r.outboxId, null, "none", new Date());
        })
        .catch((err: unknown) => log(`owner commands: ack not sent: ${(err as Error).message}`)),
    killSwitch: consoleSide.killSwitch,
    sessions: {
      rows: () => listSessions(db, {}, undefined, 10_000).filter((r) => r.status !== "closed"),
      liveState: (id) => s.sessions.liveState(id),
      stop: (id, by) => {
        hub.transaction((emit) => s.sessions.stop(id, by, emit));
      },
      start: (id, by) => {
        const waiting = queuedForSession(db, id, ["session_stopped", "busy"]).length;
        hub.transaction((emit) => s.sessions.resumeStopped(id, by, emit));
        return waiting;
      },
    },
    picked: (event) => intake.picked(event),
    memory: s.memory,
    jobs: s.scheduler.commands(),
    stickers: { ownerCommand: (i) => s.stickers.ownerCommand(i) },
    voice: base.voice,
    people: base.people,
    ...(base.shell ? { env: () => base.shell?.report() as ReturnType<ShellEnv["report"]> } : {}),
    // T11: `/fushi topics …`, and pending incident-room shares linked when the owner allows the group.
    topics: { command: (a) => s.linker.command(a), groupAllowed: (chatId) => s.linker.groupAllowed(chatId) },
    // T12: `/fushi coding …`.
    coding: { command: (a, by) => s.coding.command(a, by) },
    // Repo clones: `/fushi repos [fetch <id>]`.
    repos: {
      command: (a, by) =>
        s.clones.command(a, by, (id) => s.repos.refused().find((r) => r.repo === id)?.reason),
    },
    // A group the owner's change made polled for alerts starts from now.
    aclChanged: () => alertPoll.aclChanged(),
    // Owner decision 2026-12-14: the owner DM's main conversation hears when a group was added, allowed,
    // ignored or left, in one fixed line in its next turn's notes (never a chat message).
    groupChanged: (chatId, event) =>
      s.sessions.noteMain(
        groupNote(
          event,
          groupEntry(acl(), getGroup(db, chatId), chatId),
          keepWhenMarked("owner", false, o.config.persona.sessions.ownerDm) !== undefined,
        ),
      ),
    // Skills and packs: `/fushi skills …`.
    skills: { command: (a, by) => skillsCommand(s, a, by) },
    // Write grants: `/fushi grants [revoke <n>]`.
    grants: { command: async (a, by) => s.writeGrants.command(a, by) },
    // Knowledge §2.8: `/fushi knowledge overrides | reset <n|doc>`, the owner's class overrides.
    knowledge: { command: (a, by) => s.packs.refs.command(a, by) },
    // Upgrades: `/fushi upgrade [vX.Y.Z|cancel]`, `/fushi status`.
    upgrade: { command: (a, by) => upgrades.command(a, by), status: () => upgrades.status() },
    // `/fushi fix [<tool>]` (owner decision 2026-12-11): the pack fix FUSHI's own tool diagnosis named, on
    // `pack_request change`'s card, from the owner's typed command alone (no session, so no mark matters).
    fix: {
      health: s.packs.health,
      packs: s.packRequests,
      sources: () => base.personaLive.current().packSources,
    },
    // T19: `/fushi stats [last]`.
    stats: { command: (a) => s.usageReports.command(a) },
    // Owner decision 2026-12-13: `/fushi new` ends our DM's main conversation; safeguards §4 step 4: and closes
    // the other conversations that read outside content; skills management: also those still running with the
    // skills they started with before a change. Threads stay.
    conversations: {
      endConversation: (chatId, by) => s.router.endConversation(chatId, by),
      closeMarked: (chatId, by) => s.router.closeMarked(chatId, by),
      closeStale: (chatId, by) => s.router.closeStaleSkills(chatId, by, (id) => s.sessions.skillsChanged(id)),
      // Owner decision 2026-12-13: under `sessions.ownerDm.whenMarked: keep` the floor limits no read.
      historyKept: () => keepWhenMarked("owner", false, o.config.persona.sessions.ownerDm) !== undefined,
    },
    // Safeguards §2.5: `/fushi send <group>` forwards one of FUSHI's DM messages, verbatim, as the owner's
    // instruction (a `post_only` group takes it), through the outbox and its membership check.
    send: {
      db,
      groups: postGroups,
      secrets: () => lifecycle.secrets.values(),
      send: async (chatId, message) => {
        const r = await outbox.send({ kind: "chat", chatId }, message, {
          origin: "fushid",
          ownerInstructed: true,
        });
        return r.ok ? { ok: true, ...(r.sent?.messageId ? { messageId: r.sent.messageId } : {}) } : r;
      },
      // Genericity §4.1.1: the adapter's extra links lose their queries too, after the core's.
      extraLinks: () => {
        const a = live.current();
        return a?.extraLinks ? (t) => a.extraLinks?.(t) ?? [] : undefined;
      },
    },
    // T17: `/fushi evals on|off`: config.yaml's `evals.record`, which the Recorder and the cards read live.
    evals: {
      recording: s.evalsRecording,
      setRecording: (on) => {
        setPersonaConfig(o.paths.personaConfigFile, ["evals", "record"], on);
      },
    },
    // Safeguards §5: `/fushi research` sends a question a session wrote to the researcher, as the owner's
    // instruction; the answer goes back to that session as a fushid turn (outside content: it marks it).
    ...(s.researcher
      ? {
          research: {
            db,
            offered: (sessionId: string) => {
              const row = getSession(db, sessionId);
              return row !== undefined && offers(row.profile, "research");
            },
            ask: (a: ResearchAsk) => (s.researcher as Researcher).ask(a),
            deliver: (sessionId: string, text: string, dedupId: string) => {
              const row = getSession(db, sessionId);
              if (!row) return "gone" as const;
              const now = (o.now ?? (() => new Date()))().toISOString();
              const r = s.sessions.resumeFor(sessionId, {
                dedupId,
                chatId: row.chatId,
                chatKind: "dm",
                sender: "fushid",
                senderIsOwner: false,
                text,
                receivedAt: now,
              });
              return r === "gone" ? ("gone" as const) : ("delivered" as const);
            },
            later: (text: string) => void ownerDm.send({ form: "text", text }),
          },
        }
      : {}),
    log,
  });
  commands.startSweeper();
  handlers.commands = commands;
  const liveWindowMs = () => (o.config.persona.routing.chatWindowMinutes ?? 30) * 60_000;
  const intake = new Intake({
    ...(o.now ? { now: o.now } : {}),
    db,
    audit,
    acl,
    adapter: live.current,
    ...handlers,
    // A blocked-host card's click (owner-only, token checked): T7 host access.
    hosts: { decide: (i) => void s.hosts.decide(i) },
    // A write grant card's click (owner-only, token checked): owner sessions' folders.
    grants: { decide: (i) => void s.writeGrants.decide(i) },
    // Sticker sightings (the first is described) and the owner's sticker-card clicks (owner-only, token checked).
    stickers: { sighted: (x) => s.stickers.sighted(x), click: (i) => void s.stickers.click(i) },
    // Topic cards (T11): suggestions, Merge or Relate, nudges, deletes (owner-only, token checked).
    topics: { click: (i) => s.linker.click(i) },
    // Coding cards (T12): a dirty worktree's cleanup, an idle session, a failed start.
    coding: { click: (i) => s.coding.click(i) },
    repos: { click: (i) => s.clones.click(i) },
    // Upgrades: the confirm card and the deadline question.
    upgrade: { click: (i) => upgrades.click(i) },
    // Skills and packs: an update card's Pin or Not now.
    skills: { click: (i) => void s.skillSources.click(i) },
    // Knowledge §2.8: a repo-read doc's change notice: Keep or Make owner-only.
    knowledge: { click: (i) => void s.packs.refs.click(i) },
    // T19: the weekly report's offer card and its time-saved question.
    metrics: { click: (i) => void s.usageReports.click(i) },
    // T17: the save card's taps, and the owner's 👎 on a reply (its episode's card at once).
    evals: { click: (i) => void s.evalCards.click(i), rated: (r) => s.evalCards.rated(r) },
    // The owner's reply to a brief's card: its changes (T10); to a saved eval case's card: its cause (T17).
    // Safeguards §5: to a research card: the questions as they should be (they run as the owner's words).
    ownerReplies: {
      take: (m) =>
        s.desk.ownerReply(m) || s.evalCards.ownerReply(m) || (s.researchCards?.ownerReply(m) ?? false),
    },
    // Safeguards §5: a tainted owner session's research card: Run all or No (owner-only, token checked).
    ...(s.researchCards ? { research: { click: (i) => void s.researchCards?.click(i) } } : {}),
    // Safeguards §7 step 4: the leftover card: End a group, or Leave them (owner-only, token checked).
    leftovers: { click: (i) => void s.leftovers.click(i) },
    // Trust this (owner decision 2026-12-12): the owner vouches for what they sent (owner-only, token checked).
    trust: { click: (i) => void s.trustCards.click(i) },
    startedAt: o.startedAt,
    liveWindowMs,
    ownerDmKnown: () => void card.ensure(),
    log,
  });
  // A platform may not reliably redeliver what was sent while nobody was connected: read it when the adapter
  // first connects and after each drop; each message younger than the chat window is handled live, older
  // ones go to the away list. A chat whose read fails is retried; the owner hears only of one that keeps
  // failing for minutes (owner decision, 2026-12-01).
  const history = startBackfill({
    ...(o.now ? { now: o.now } : {}),
    db,
    acl,
    adapter: live.current,
    intake,
    config: {
      lookBackMs: o.config.persona.backfill.lookBackHours * 60 * 60 * 1000,
      maxPerChat: o.config.persona.backfill.maxMessagesPerChat,
    },
    audit,
    log,
    liveWindowMs,
    notify: (summary) => {
      log(`away list: ${awayLine(summary)}`);
      commands.arrivedWhileAway(summary);
    },
    gapNotices: {
      unread: (n) => {
        log(
          `history: telling the owner ${n.chatIds.join(", ")} can't be read${n.unreachable ? " (unreachable)" : ""}`,
        );
        return commands.historyUnread(n);
      },
      caughtUp: (n) => commands.historyCaughtUp(n),
    },
    after: () => consoleSide.reporter.sync(),
  });
  // Where the platform doesn't push other bots' messages, the groups with an alert source are polled for them
  // (T5; AlertPoll reads `capabilities.botMessagesPushed`).
  const alertPoll = new AlertPoll({
    ...(o.now ? { now: o.now } : {}),
    db,
    acl,
    adapter: live.current,
    intake,
    pollSeconds: () => base.personaLive.current().alerts.pollSeconds,
    liveWindowMs,
    lookBackMs: () => o.config.persona.backfill.lookBackHours * 60 * 60 * 1000,
    history,
    startedAt: o.startedAt,
    notify: (text) => notices.publish("owner.notice", { text }),
    log,
  });
  alertPoll.start();

  // 6. The configured adapter, made by the lifecycle once its secrets are set.
  const chat: AdapterSpec = {
    name: base.adapter.name,
    requiredSecrets: base.adapter.requiredSecrets,
    create(secrets, link) {
      const adapter = base.adapter.create({
        secrets,
        store: new RegistryAdapterStore(db),
        sink: intake.sink,
        link: {
          connected: () => {
            link.connected();
            trial?.connected();
            configTrial.connected();
            tellEnded();
            history.connected();
            // Approval cards owed while the adapter was down, and card edits that failed (T10).
            void s.desk.connected();
            // The leftover card the start's sweep owes the owner (safeguards §7 step 4).
            void s.leftovers.connected();
            // The allowlisted groups' member names, for naming senders without the directory.
            void adapter.warmMemberNames?.(acl().chats.map((c) => c.id));
            // Groups FUSHI is in that nothing records: their setup cards (first setup, T18).
            void commands.connected();
            // Job runs waiting for the chat after a start or a wake go now (T13).
            s.scheduler.connected();
            // T19: the weekly report's offer, once ever, when the owner's DM is known.
            void s.usageReports.offer().catch((err: unknown) => log(`metrics: ${(err as Error).message}`));
            // Sends left waiting by the last fushid: under an hour old resent with their own key, older dropped;
            // then the controls card, below the lines a start held for the connection. Every connection waits
            // for the first one's resend, so a connection that flaps doesn't let the card go first.
            resumed ??= outbox
              .resumeAtStart()
              .then(
                () => undefined,
                (err: unknown) => log(`outbox: ${(err as Error).message}`),
              )
              .then(() => {
                heldSendsOut = true;
              });
            void resumed.then(() => card.ensure());
            // Messages queued for busy sessions before a restart go out once the chat is back.
            s.sessions.deliverQueued();
            // The upgrade's lines a start owes (the last switch's outcome), once the chat can take them.
            void upgrades.connected().catch((err: unknown) => log(`upgrade: ${(err as Error).message}`));
            // A parked spare for the routing model, so the first unclear message doesn't wait for a start;
            // one that failed while the network was down (or the machine asleep) is retried now.
            s.routeModel.rewarm?.();
          },
          disconnected: (error) => {
            trial?.disconnected();
            configTrial.disconnected();
            history.disconnected();
            link.disconnected(error);
          },
        },
        log,
      });
      live.set(adapter);
      return {
        start: () => adapter.start(),
        stop: async () => {
          live.clear();
          await adapter.stop();
        },
        connection: () => adapter.connection(),
      };
    },
  };

  // 7. The lifecycle. A session that ran when the last fushid died is idle again (its process group is
  // killed) before anything can reach it.
  s.sessions.reconcileAtStart();
  s.router.start();
  // T13: runs a dead fushid left going are failed, never redone; then the 5 s tick (catch up once).
  s.scheduler.start();
  for (const e of o.opened ?? [])
    audit.write({
      actor: "fushid",
      kind: e.kind === "backup" ? "registry.backup" : "registry.newer",
      decision: e.kind === "backup" ? "done" : "running",
      refs:
        e.kind === "backup"
          ? { file: e.file, from: e.from, to: e.to }
          : { registry: e.registry, code: e.code, floor: e.floor },
    });
  const onTrial = trial?.start();
  const configOnTrial = configTrial.start();
  void upgrades.atStart().catch((err: unknown) => log(`upgrade: at start: ${(err as Error).message}`));
  audit.write({
    actor: "fushid",
    kind: "daemon.started",
    decision: "started",
    refs: {
      ...(o.slot ? { slot: o.slot.root, via: o.slot.via ?? "current" } : {}),
      trial: onTrial !== undefined,
      ...(configOnTrial ? { configChange: configOnTrial.id } : {}),
      ...(onTrial ? { upgrade: onTrial.id } : {}),
    },
  });
  const daemon = new Daemon({
    console: consoleSide.server,
    adapters: [chat],
    loadSecrets: () => loadSecrets(o.paths.secretsDir, o.paths.secretsFile),
    audit,
    state: lifecycle,
  });
  notices.answer("secrets.changed", () => daemon.secretsChanged());
  // Before the start: its last change (limited → running once the adapter connected) must reach the card.
  reportControls(consoleSide, daemon, card);

  // T16: the clean shutdown (design §15): stop new work and mark the controls card down, keep unsent
  // replies, end running work keeping the sessions, then the chat and the console, then the registry. One
  // hard deadline over all of it (./shutdown.ts).
  const shutdownSteps = (by: string, options: BeginOptions): ShutdownStep[] => [
    {
      name: "stop new work",
      run: () => {
        trial?.stop();
        configTrial.stop();
        upgrades.close();
        // `daemon.status` says shutting_down; every other console request is refused from here on.
        consoleSide.reporter.changed();
        stopRenewing();
        commands.close();
        alertPoll.stop();
        offActivity();
        offApprovals();
        // All at once: this step is synchronous, so no timer fires between its lines anyway.
        for (const stop of timers) stop();
        // The scheduler stops first: runs going end `shutdown`; missed slots follow "catch up once".
        s.scheduler.stop();
        s.evals.stop();
        s.packs.programs.close();
        s.packs.health.close();
        s.desk.close();
        base.shell?.stop();
        rotator?.stop();
      },
    },
    {
      // Right after new work stops, as §15's first step says: the card's edits go through the outbox, which
      // refuses edits once closed (the next step), and the chat is still connected. The card edits nothing
      // after this, so session counts changing as the sessions end don't edit it either.
      name: "controls card",
      run: (deadline) =>
        card.shutdown(
          Math.max(0, Math.min(3_000, deadline.getTime() - Date.now() - 1_000)),
          options.restart ? downForSwitch(o.paths.home) : undefined,
        ),
    },
    {
      // Waiting sends stay `pending`: the next start sends those still under an hour old.
      name: "keep unsent replies",
      run: () => outbox.close(),
    },
    {
      name: "stop routing",
      run: () => {
        s.refresher.stop();
        s.router.stop();
        s.routeModel.close?.();
        s.summaryModel.close?.();
      },
    },
    {
      // Interrupted, tools killed, each card and SDK session ID saved; 10 s of the 15 (§15), even after the
      // card's step took its 3 s, leaving 2 s for the chat, the console and the registry.
      name: "sessions",
      run: (deadline) => s.sessions.shutdown(sessionsDeadline(deadline)),
    },
    { name: "chat and console", run: () => daemon.stop() },
    {
      name: "registry",
      run: () => {
        audit.write({
          actor: by === "console" ? "console" : "fushid",
          kind: "daemon.shutdown",
          decision: "done",
          refs: {
            by: by === "console" ? "owner" : by,
            ...(options.restart ? { restart: true } : {}),
            ...(options.refs ?? {}),
          },
        });
        db.close();
      },
    },
  ];
  const stopper = new Shutdown({
    steps: shutdownSteps,
    log,
    ...(o.shutdownDeadlineMs === undefined ? {} : { deadlineMs: o.shutdownDeadlineMs }),
    ...(o.exit ? { exit: o.exit } : {}),
  });
  // An upgrade under way or on trial holds config changes back, and a config change on trial holds an upgrade.
  configHooks.upgradeBusy = () =>
    trial?.active() || openUpgrade(db) !== undefined
      ? "an upgrade is under way or on trial: ask again once it is done (about a minute after FUSHI is back)"
      : undefined;
  // After an approved change is written: the session's reply goes out first, then fushid restarts to load it.
  configHooks.restart = (r) => {
    setTimeout(
      () => void stopper.begin("config", { restart: true, refs: { id: r.id } }),
      RESTART_DELAY_S * 1000,
    );
  };

  return {
    daemon,
    console: consoleSide,
    stopper,
    shutdown: (by = "owner", options = {}) => stopper.begin(by, options),
    watchPacks: () => s.packs.watch(),
    exitCode: (code) => trialExitCode(code, trial?.active() ?? false, stopper.by()),
  };
}

/**
 * Step 3 (T7, T6): approvals, persona memory, the session manager and the router. The session manager
 * comes before the router, which delivers to it; what the sessions tell the router goes by notices.
 * Sessions send through the outbox (T9); after each turn the episode's label and summary are refreshed.
 * T10's approval desk comes first: the sessions' `ask_owner` and `brief` go to it. T13's scheduler comes
 * before both: the desk shows its job cards and the sessions call its tools; it starts runs, resumes
 * follow-ups and records job approvals through questions the session manager and the desk answer.
 */
/** What `config_request` needs from the start-up that comes after the sessions: filled there. */
interface ConfigHooks {
  /** Why no config change now (an upgrade under way or on trial), or undefined. */
  upgradeBusy?: () => string | undefined;
  /** An approved change was written: restart shortly to load it. */
  restart?: (r: ConfigChangeRecord) => void;
}

/** What `pack_request` and `config_request` are built from: compose's own parts (a test gives stand-ins). */
export interface RequestsParts {
  paths: Paths;
  config: () => PersonaConfig;
  packs: {
    /** `~/.fushi/packs`. */
    homeDir: string;
    /** The live load with one pack read from another folder (an install's plan). */
    loadOne: (name: string, dir: string) => PackLoad;
    /** The live load as it is now. */
    readonly load: PackLoad;
    /** A skills source's snapshot at the lock's pin. */
    snapshot: (id: string) => SnapshotInfo | undefined;
    /** The packs' live reload, held from an install's swap until the restart. */
    hold: { pause: () => void; resume: () => void };
    /** Tool health: `show`'s lines, `diagnose`, and blocked-call observations for the pack editor (src/core/packs/health.ts). */
    health?: Pick<ToolHealth, "lines" | "diagnose"> &
      Partial<Pick<ToolHealth, "observationsForPack" | "allObservationsForPack">>;
  };
  /** Folders sessions may write besides the loaded tools': the write grants, repos' trees and writable ones. */
  writable: () => string[];
  /** The registry's own secret key (`fingerprintKey`): install records are signed with a key from it. */
  registryKey: () => Buffer;
  /** Owner's shell PATH (optional): passed to pack editor observation path validation (N2). */
  ownerPath?: () => string | undefined;
  /**
   * Where a program the loaded tools run resolves, as fushid's fingerprint of it records (src/core/packs/
   * fingerprints.ts); undefined when it has none. A session-written tool runs only such a program.
   */
  programPath?: (program: string) => string | undefined;
  /**
   * Runs a program's help for `pack_request help` (owner decision 2026-12-14): as fushid's own probes run,
   * no network, no Keychain, no credential file. Without it, `help` is refused.
   */
  runHelp?: HelpRunner;
  /**
   * Runs a pack's self-check on each candidate version before its card (owner decision 2026-12-18): as
   * fushid's own probes run, in a read-only copy of the version. Without it, a pack that declares one is refused.
   */
  selfCheck?: SelfCheckRunner;
  /** The audit log: each self-check run is a row. */
  audit?: { write: (e: AuditEntry) => unknown };
  /**
   * FUSHI's loaded secret values, read at each use: a tool's definition `pack_request show` gives hides a
   * string holding one (owner decision 2026-12-14).
   */
  secretValues?: () => Iterable<string>;
  reposNotes: (raw: RepoRegistry) => string[];
  hooks: ConfigHooks;
  /** git in a pack source's checkout: the card's look at which files hold uncommitted changes (2026-12-12). */
  packGit?: PackGit;
  /**
   * A text to the owner's DM from fushid itself (OwnerDm's `send`): what an install refused, quoting the
   * source, which the session never gets. Without it, fushid's log only.
   */
  ownerNotice?: (text: string) => Promise<{ ok: boolean; reason?: string }>;
  /**
   * The clean writers' model (owner decision 2026-12-19): FUSHI's pack editor runs on it. Without it a
   * session's pack change is refused.
   */
  writerModel?: WriterModel;
  log?: (message: string) => void;
  now?: () => Date;
}

/**
 * `pack_request` (src/core/packs/install.ts) and `config_request` (src/core/config/requests.ts). Packs: an
 * owner DM session's `pack_request` lists the installed packs and the registered sources (what each holds
 * now), and plans an install from one with the live loader; only the owner's tap swaps it in, and fushid
 * restarts to run it on trial. Config: `config_request` shows config.yaml or repos.yaml and plans a change
 * checked as the loader checks the file; only the owner's tap writes it, and fushid restarts to load it on
 * trial. A pack source a change adds or changes is checked as an install card checks it (2026-12-04): the
 * same limits, the pinned snapshots. Neither changes anything while an upgrade or another change is on trial.
 * An install's refusal tells the session the kind of problem only; what exactly is wrong, quoting the
 * source, goes to the owner's DM from fushid (`RefusalNotices`, 2026-12-04).
 */
export function packAndConfigRequests(p: RequestsParts): {
  packRequests: PackRequests;
  configRequests: ConfigRequests;
  packEditor: PackEditor;
} {
  // The install records' key, derived once, on first use; a registry that can't be read now gives none
  // (records read as none, an install writes none) and is asked again next time.
  let recordKey: Buffer | undefined;
  const key = (): Buffer | undefined => {
    if (recordKey === undefined)
      try {
        recordKey = packRecordKey(p.registryKey());
      } catch {
        return undefined;
      }
    return recordKey;
  };
  const onTrial = (what: string) =>
    p.hooks.upgradeBusy?.() ??
    (changeOnTrial(changeRecordFile(p.paths.personaDir))
      ? `an earlier ${what}change is still on trial: ask again once it holds (about a minute after FUSHI is back)`
      : undefined);
  // What an install refused, quoting the source: to the owner from fushid, never to the session (2026-12-04).
  const refusals = new RefusalNotices({
    send: p.ownerNotice ?? (async () => ({ ok: false, reason: "no owner DM here" })),
    log: p.log ?? (() => {}),
    ...(p.now ? { now: p.now } : {}),
  });
  const packRequests = new PackRequests({
    homeDir: p.packs.homeDir,
    backupsDir: join(p.paths.backupsDir, "packs"),
    personaDir: p.paths.personaDir,
    config: p.config,
    snapshot: p.packs.snapshot,
    load: p.packs.loadOne,
    live: () => p.packs.load,
    // A source folder FUSHI's sessions and tools can't write: not FUSHI's home, a temp or shared folder, or
    // one a session or a loaded tool may write (write grants, repos' writable folders and coding trees, the
    // loaded tools' `writable` folders).
    sourceLimits: () =>
      sourceLimits(
        homedir(),
        p.paths.home,
        [...p.writable(), ...p.packs.load.tools.flatMap((t) => t.writable ?? [])].map((d) =>
          d.startsWith("~/") ? join(homedir(), d.slice(2)) : d,
        ),
      ),
    watch: p.packs.hold,
    recordKey: key,
    blocked: () => onTrial(""),
    restart: (r) => p.hooks.restart?.(r),
    tellOwner: (r) => refusals.tell(r),
    // Each loaded tool's health in `show`, and `diagnose` (2026-12-10).
    ...(p.packs.health ? { health: p.packs.health } : {}),
    ...(p.programPath ? { programPath: p.programPath } : {}),
    ...(p.runHelp ? { runHelp: p.runHelp } : {}),
    ...(p.selfCheck ? { selfCheck: p.selfCheck } : {}),
    ...(p.audit ? { audit: p.audit } : {}),
    ...(p.log ? { log: p.log } : {}),
    ...(p.secretValues ? { secrets: p.secretValues } : {}),
    ...(p.packGit ? { git: p.packGit } : {}),
    ...(p.now ? { now: p.now } : {}),
  });
  const configRequests = new ConfigRequests({
    files: { config: p.paths.personaConfigFile, repos: p.paths.reposFile },
    paths: p.paths,
    blocked: () => onTrial("config "),
    reposNotes: p.reposNotes,
    checkPackSource: (name, source) => packRequests.check(name, source),
    restart: (r) => p.hooks.restart?.(r),
    ...(p.now ? { now: p.now } : {}),
  });
  // FUSHI's pack editor (owner decision 2026-12-19): a session's pack change, written by a fresh writer session
  // from the owner's own words; its reason, when it writes none, to the owner as the planner's notices go.
  const observations = p.packs.health?.observationsForPack;
  const allObservations = p.packs.health?.allObservationsForPack;
  const packEditor = new PackEditor({
    requests: packRequests,
    model: p.writerModel,
    ...(observations
      ? {
          observations: (pack: string) => observations.call(p.packs.health, pack),
          ...(allObservations
            ? { allObservations: (pack: string) => allObservations.call(p.packs.health, pack) }
            : {}),
          homes: { home: homedir(), fushiHome: p.paths.home },
          ...(p.ownerPath ? { ownerPath: p.ownerPath } : {}),
        }
      : {}),
    tellOwner: (r) => refusals.tell(r),
    ...(p.audit ? { audit: p.audit } : {}),
    ...(p.log ? { log: p.log } : {}),
    ...(p.now ? { now: p.now } : {}),
  });
  return { packRequests, configRequests, packEditor };
}

function sessionsAndRouting(
  b: Base,
  hub: EventHub,
  outbox: Outbox,
  ownerDm: OwnerDm,
  chatOut: ChatOut,
  ownerNotices: Pick<ChatOut, "edit">,
  configHooks: ConfigHooks = {},
) {
  const { db, notices, audit, paths, config, lifecycle, live, acl, log } = b;
  // Taken once, before the trial or anything else rewrites state.json: an upgrade's restart is named only
  // in the start right after it (§2.9).
  const shutdownWhy = takeShutdownWhy(paths.home);
  // What the cards and the console show of an approval: known secret values and credential-looking values
  // masked (the recorded action stays exact).
  const redact = redactor(() => lifecycle.secrets.values());
  const approvals = new Approvals({ ...(b.now ? { now: b.now } : {}), db, hub, audit, redact });
  const notifier = new OsNotifier({ secrets: () => lifecycle.secrets, log });
  // T12 Q9: the repo registry, re-read when repos.yaml changes (like the ACL); Q6: the persona config's
  // owner-maintained docHosts, re-read when config.yaml changes. Neither waits for a restart.
  // Repo clones (repo-clones.md): FUSHI's own clone of each repo with a remote; the registry reads a clone
  // once it is ready (a clone's state change reloads it).
  const cloneBook = new CloneBook(db);
  const repos = new RepoSource({
    file: paths.reposFile,
    paths,
    audit,
    notify: (text) => void ownerDm.send({ form: "text", text }),
    clones: cloneBook,
  });
  // Safeguards §2.3: `readOwnerMemory` is retired (coding sessions read only their own places): logged once.
  const ownerMemory = repos
    .current()
    .filter((r) => r.readOwnerMemory)
    .map((r) => r.id);
  if (ownerMemory.length > 0)
    log(
      `repos.yaml: readOwnerMemory is retired and ignored (${ownerMemory.join(", ")}): coding sessions read only their own places`,
    );
  const repoGit = spawnGit({ secrets: () => lifecycle.secrets });
  const clones = new Clones({
    ...(b.now ? { now: b.now } : {}),
    db,
    book: cloneBook,
    audit,
    git: repoGit,
    paths,
    repos: () => repos.current(),
    everyMinutes: () => repos.fetchConfig().everyMinutes,
    disk: new DiskGuard({ limits: () => b.personaLive.current().coding }),
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    log,
  });
  const personaLive = b.personaLive;
  // T14: the packs the persona config lists, loaded once at start: their tool manifests (sessions, the desk
  // and the scheduler read them), skills (linked into the persona's skills folder), policy and docs.
  // Knowledge read from registered repos (knowledge.md §2.8): tracked files at each repo's read commit,
  // through git's read hardening and no transport.
  const knowledgeGit = b.sourceGit ?? realSourceGit({ secrets: () => lifecycle.secrets, readOnly: true });
  const packs = installedPacks(b, ownerDm, {
    repos: () => repos.current(),
    git: knowledgeGit,
    out: ownerNotices,
  });
  const serviceIndex = new ServiceIndex({ git: knowledgeGit, repos: () => repos.current(), log });
  const serviceHints = new ServiceHints({
    db,
    index: serviceIndex,
    repos: () => repos.current(),
    docVisible: (id, profile, chatId) => {
      const d = packs.access.library().get(id);
      return d !== undefined && visible(d, packs.access.viewer(profile, chatId));
    },
  });
  const manifest = (): readonly ToolSpec[] => packs.load.tools;
  // Skills §4c: enum arguments that take aliases, from a tracked file of a registered repo at its read commit.
  const argAliases = new AliasIndex({
    git: knowledgeGit,
    repos: () => repos.current(),
    tools: manifest,
    notify: (text) => {
      audit.write({ actor: "fushid", kind: "tool.aliases", decision: "notice", reason: text.slice(0, 300) });
      void ownerDm.send({ form: "text", text }).catch(() => undefined);
    },
    notices: b.onceNotices,
    log,
  });
  // Skills and packs: the sources' mirrors and pinned snapshots, the daily check and its DM cards, pins.
  const sourceGit = b.sourceGit ?? realSourceGit({ secrets: () => lifecycle.secrets });
  const skillSources = new SkillSources({
    db,
    audit,
    git: sourceGit,
    sourcesDir: paths.sourcesDir,
    lockFile: paths.lockFile,
    lock: packs.lock,
    config: () => personaLive.current().skills,
    scripts: () => packs.load.scripts,
    validate: packs.validate,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    changed: () => packs.reload(),
    log,
  });
  // Skills management: `/fushi skills available|enable|disable|show` and `fushi skills …` edit the lock's
  // lists (one writer at a time with the pins); a repo's own skills are read at its read commit.
  const skillManager = new SkillManager({
    lockFile: paths.lockFile,
    lock: packs.lock,
    snapshot: (id, commit) => packs.sets.snapshot(id, commit),
    configured: () => Object.keys(personaLive.current().skills.sources),
    packSkills: () => packs.load.skills,
    repos: () =>
      repos
        .current()
        .filter((r) => r.allow === "code")
        .map((r) => ({
          id: r.id,
          ...(r.skillsDir ? { skillsDir: r.skillsDir } : {}),
          gitDir: r.gitDir,
          defaultBranch: r.defaultBranch,
        })),
    repoGit: knowledgeGit,
    audit,
    // Its write re-reads the lock, whose change reloads the packs (LockSource's onChange): nothing more.
    exclusive: (fn) => skillSources.exclusive(fn),
  });
  // Skills, through FUSHI (2026-12-02): an owner DM session's `skills_list` reads what the skills command's
  // read verbs answer; its `skills_request` plans a change with the manager's own checks, and only the
  // owner's tap applies it through the same enable/disable. `check` raises a source's update card.
  const skillsWiring: SkillsWiring = { skillManager, skillSources, packs, repos };
  const skillRequests = new SkillRequests({
    manager: skillManager,
    // The read verbs only, and no source's fetch error (git's words, which may quote the remote).
    read: async (args) => (await skillsRead(skillsWiring, args, { errors: false })) ?? SKILLS_USAGE,
    // As the scheduled check: a head touching none of the watched paths is skipped, never forced.
    check: async (source) => {
      const ids = source ? [source] : skillSources.configured();
      const lines: string[] = [];
      for (const id of ids) lines.push(await skillSources.check(id));
      return lines.join("\n");
    },
    configured: () => skillSources.configured(),
  });
  // Packs and FUSHI's own config, through FUSHI (2026-12-03): `pack_request` and `config_request`, each
  // change held for the owner's tap (`packAndConfigRequests`).
  // The clean writers (owner decision 2026-12-19): a throwaway run per job, no sessions row.
  const writerModel = b.modules.runtime.writerModel?.({
    secrets: () => lifecycle.secrets,
    never: b.neverPassed,
    configDir: paths.claudeConfigDir,
    cwd: join(paths.personaDir, "writers"),
    onStderr: (t) => log(`writer model: ${t.trim().slice(0, 300)}`),
    log,
  });
  const { packRequests, configRequests, packEditor } = packAndConfigRequests({
    paths,
    config: () => personaLive.current(),
    packs: {
      homeDir: packs.homeDir,
      loadOne: (name, dir) => packs.loadOne(name, dir),
      get load() {
        return packs.load;
      },
      snapshot: (id) => {
        const pin = packs.lock.current().pins.get(id);
        return pin ? packs.sets.snapshot(id, pin) : undefined;
      },
      health: packs.health,
      hold: packs.hold,
    },
    writable: () => [
      ...writeGrants.list().map((l) => l.grant.folder),
      ...repos.current().flatMap((r) => [r.worktreeDir, ...(r.writable ?? [])]),
    ],
    registryKey: () => fingerprintKey(db),
    ownerPath: () => ownerPathOf(b.shell),
    // A session-written tool's program (owner decision 2026-12-11): one fushid has fingerprinted.
    programPath: (program) => fingerprint(db, program)?.path,
    // A program's help for a session proposing a tool (owner decision 2026-12-14): a probe's sandbox, the
    // live secrets and PATH read at each run.
    runHelp: (argv, h) =>
      helpRunner({
        homes: { home: homedir(), fushiHome: paths.home },
        ownerPath: ownerPathOf(b.shell),
        secrets: lifecycle.secrets,
        log,
      })(argv, h),
    // A pack's self-check on each candidate version (2026-12-18): a probe's sandbox in a read-only copy of it.
    selfCheck: (argv, h) =>
      selfCheckRunner({
        homes: { home: homedir(), fushiHome: paths.home },
        ownerPath: ownerPathOf(b.shell),
        secrets: lifecycle.secrets,
        log,
      })(argv, h),
    audit,
    // A tool's definition hides a string holding one of FUSHI's secrets as loaded now (2026-12-14).
    secretValues: () => lifecycle.secrets.values(),
    reposNotes: (raw) => {
      const r = checkRegistry(raw, paths, homedir(), (id) => cloneBook.get(id));
      return [...r.refused.map((x) => `${x.repo}: ${x.reason}.`), ...r.notes];
    },
    hooks: configHooks,
    packGit: realPackGit({ secrets: () => lifecycle.secrets }),
    ownerNotice: (text) => ownerDm.send({ form: "text", text }),
    // The clean writers (owner decision 2026-12-19): a throwaway run per job, no sessions row.
    ...(writerModel ? { writerModel } : {}),
    log,
    ...(b.now ? { now: b.now } : {}),
  });
  // A session's typed tool that timed out or failed on the network: fushid checks whether its declared
  // hosts answer at all (each answer kept a minute), and `fushi doctor` checks every loaded tool's.
  const reachability = new HostReachability();
  // Undeclared hosts a tool tried: blocked by the runner; the owner hears once per tool and host per run.
  const blockedToldOwner = new Set<string>();
  // The Gate before every typed tool that reads a repo (repo-clones.md §2.3): the scheduler's checks and the
  // desk's approved actions run through here; the session manager runs it itself.
  const runManifestTool = async (
    spec: ToolSpec,
    input: unknown,
    ctx: { sessionId: string; signal: AbortSignal },
  ) => {
    const g = await gateCall(clones, spec, input);
    if (!g.ok) {
      audit.write({
        actor: ctx.sessionId,
        kind: "tool.call",
        decision: "refused",
        reason: "gate",
        refs: { tool: spec.name, dataClass: spec.dataClass },
      });
      return gateRefusal(spec, g.reason);
    }
    return withGateNote(await runUngated(spec, input, ctx), g.note);
  };
  const runUngated = (spec: ToolSpec, input: unknown, ctx: { sessionId: string; signal: AbortSignal }) =>
    runTool(spec, input, {
      repos: { repos: [...repos.current()] },
      secrets: lifecycle.secrets,
      audit,
      actor: ctx.sessionId,
      signal: ctx.signal,
      // A passthrough tool's `writable` folders are checked against these (src/core/manifests/run.ts).
      homes: { home: homedir(), fushiHome: paths.home },
      // The owner's PATH: no call writes in its folders.
      ownerPath: ownerPathOf(b.shell),
      log,
      aliases: argAliases,
      blockedHosts: (tool, hosts, worked) => {
        const fresh = hosts.filter((h) => !blockedToldOwner.has(`${tool} ${h}`));
        if (fresh.length === 0) return;
        for (const h of fresh) blockedToldOwner.add(`${tool} ${h}`);
        notices.publish("owner.notice", {
          text: `${tool} tried to reach ${fresh.join(", ")}, which its pack doesn't declare: blocked${worked ? "; the tool still worked" : ", and the tool failed (it may need that host)"}. Declare it in the pack's tools.yaml if it should be allowed.`,
        });
      },
    });
  const groupName = async (chatId: string): Promise<string | undefined> => {
    const a = live.current();
    if (!a) return undefined;
    try {
      return (await a.groupMetadata(chatId, acl().owner.tenantId)).name || undefined;
    } catch {
      return undefined;
    }
  };
  // T13: timed jobs, follow-ups and login reminders. It reaches the sessions and the desk, built after it,
  // through questions they answer below.
  const scheduler = new Scheduler({
    ...(b.now ? { now: b.now } : {}),
    db,
    hub,
    audit,
    held: () => b.upgradeLate.hold?.() !== undefined,
    sessions: {
      start: (spec) =>
        notices.ask("scheduler.startRun", spec, () => {
          throw new Error("the session manager isn't running");
        }),
      resumeFor: (sessionId, turn) =>
        notices.ask("scheduler.resume", { sessionId, turn }, () => "gone" as const),
      kill: (sessionId, by, emit) =>
        notices.ask("scheduler.closeRun", { sessionId, by, emit }, () => undefined),
    },
    requestJob: (from, action, reason) =>
      notices.ask("scheduler.requestJob", { from, action, reason }, () => {
        throw new Error("the approval desk isn't running");
      }),
    acl,
    ownerDmChat: () => ownerDm.chatId(),
    connected: () => live.current()?.connection().connected === true,
    checkDestination: async (chatId, ownerSetUp) => {
      const a = live.current();
      if (!a) return { ok: false, reason: "adapter-not-running" };
      return checkBeforeSend({ kind: "chat", chatId }, acl(), a, SEND_MEMBERSHIP_MAX_AGE_MS, {
        ownerInstructed: ownerSetUp,
      });
    },
    chatName: groupName,
    notifyOwner: (text) => void ownerDm.send({ form: "text", text }),
    // A job card shown in its group passes the drafting session's group reply checks.
    groupCheck: (text, sessionId) => {
      const r = config.persona.replies;
      const c = checkGroupText(text, {
        read: new SessionReads({ db, minChars: () => r.overlapMinChars }).has(sessionId),
        overlapLines: r.overlapLines,
        overlapMinChars: r.overlapMinChars,
        identifiers: [...builtinIdentifiers(b.adapterNames), ...compileIdentifiers(r.identifierPatterns)],
        secrets: lifecycle.secrets.values(),
        extraCodeLines: (t) => live.current()?.extraCodeLines?.(t) ?? [],
      });
      return c.ok ? { ok: true } : { ok: false, reason: c.reason };
    },
    manifest,
    // Safeguards §4: a check's tool is named with its pack, from the load whose spec it runs.
    packOf: packs.packOf,
    runTool: runManifestTool,
    logins: () => config.persona.logins,
    // T19: the weekly usage report, a built-in job run in code.
    builtin: (_action, run) =>
      notices.ask("scheduler.builtin", { slot: run.slot }, () =>
        Promise.resolve({ ok: false as const, error: "the usage reports aren't running" }),
      ),
    log,
  });
  // T19: the weekly usage report (its offer card, the run, the time-saved card) and `/fushi stats`.
  const usageReports: UsageReports = new UsageReports({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    acl,
    owner: ownerDm,
    out: ownerNotices,
    createJob: (j) => scheduler.createBuiltin(j),
    hasJob: () =>
      db
        .prepare(
          "SELECT 1 FROM jobs WHERE action = 'usage_report' AND status IN ('active', 'paused') LIMIT 1",
        )
        .get() !== undefined,
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    log,
  });
  notices.answer("scheduler.builtin", (q) => usageReports.run(q.slot));
  // T10: approval cards in the owner's DM, the OS notification when they can't go, group asks and briefs.
  // FUSHI's brief writer (owner decision 2026-12-19, clean writers step 3): every coding brief, written by a
  // fresh writer session from the owner's own words, the repo at its default branch in FUSHI's clone, and its
  // agent docs.
  const briefWriter = new BriefWriter({
    model: writerModel,
    reader: async (repo) => {
      const gitDir = clones.path(repo.id);
      if (!gitDir || repo.clone?.state !== "ready") return { refused: "FUSHI's clone of it isn't ready yet" };
      const commit = await clones.remoteTip(repo.id, repo.defaultBranch);
      if (!commit) return { refused: `its clone has no ${repo.defaultBranch}` };
      return gitRepoReader(repoGit, gitDir, commit);
    },
    topicExists: (id) => db.prepare("SELECT 1 FROM topics WHERE topic_id = ?").get(id) !== undefined,
    audit,
    log,
    ...(b.now ? { now: b.now } : {}),
  });
  const desk = new ApprovalDesk({
    ...(b.now ? { now: b.now } : {}),
    briefWriter,
    db,
    approvals,
    audit,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    connected: () => live.current()?.connection().connected === true,
    notify: () => void notifier.notify(),
    addNote: (sessionId, note) => notices.publish("approval.outcome", { sessionId, note }),
    groupLine: async (chatId, replyTo, text) => {
      const r = await outbox.send(
        { kind: "chat", chatId, ...(replyTo ? { replyTo } : {}) },
        { form: "text", text },
        { origin: "fushid" },
      );
      if (!r.ok) log(`approvals: group line not sent: ${r.reason}`);
    },
    chatLabel: (chatId) => {
      if (chatId === ownerDm.chatId()) return "the owner's DM";
      const c = acl().chats.find((x) => x.id === chatId);
      return c ? `a ${c.kind} group (${chatId})` : chatId;
    },
    repos: () => repos.current(),
    ownerTool: (name) => manifest().find((t) => t.name === name),
    runTool: runManifestTool,
    // T13: a job card goes into the group the job posts to (the owner asked for it there).
    jobs: {
      destination: (action) => scheduler.cardDestination(action),
      card: (action) => scheduler.cardLines(action),
      check: (text, sessionId) => scheduler.cardCheck(text, sessionId),
      approved: (a, action, by) => scheduler.approved(a, action, by),
    },
    groupCard: async (chatId, message, o) => {
      const r = await outbox.send({ kind: "chat", chatId }, message, {
        origin: "fushid",
        ownerInstructed: o.ownerInstructed,
      });
      return r.ok ? { ok: true, sent: r.sent } : { ok: false, reason: r.reason };
    },
    // T12: the approved brief's coding session (the coding desk, below).
    coding: { start: (b) => coding.start(b) },
    redact,
    // 2026-11-18: a workspace change's card, as the request was planned.
    workspaceCard: (input) => workspace.card(input),
    log,
  });
  // Blocked-host cards (T7): the owner's tap widens the allowlist; fushid writes config.yaml, never a session.
  const hosts = new HostAccess({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    configFile: paths.personaConfigFile,
    internalHosts: config.persona.sessions.internalHosts,
    hostKinds: config.persona.sessions.hostKinds,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    sessions: {
      addNote: (sessionId, note) => notices.publish("approval.outcome", { sessionId, note }),
      widened: (sessionId) => notices.publish("session.networkWidened", { sessionId }),
    },
    // Safeguards §3: the session's mark as the registry holds it (set before the tool that read the outside
    // content returns); a session the registry doesn't know counts as marked.
    outside: (sessionId) => getSession(db, sessionId)?.outsideContent ?? true,
    // Owner decision 2026-12-13: an owner DM session under `sessions.ownerDm.whenMarked: keep` keeps its
    // hosts and a clean card once marked; a session the registry doesn't know doesn't.
    keeps: (sessionId) => {
      const row = getSession(db, sessionId);
      return (
        row !== undefined &&
        keepWhenMarked(row.profile, row.jobId !== undefined, config.persona.sessions.ownerDm) !== undefined
      );
    },
    log,
  });
  // An old config.yaml key name is read as its new one: one line at start (and `fushi doctor` says it).
  for (const r of renamedConfigKeys(config.persona))
    log(
      `config: ${r.old} is the old name of ${r.now}, read as it: \`fushi config migrate\` renames it, with a backup to put back before going back to an older release (an older one refuses the new name)`,
    );
  // The network floor (safeguards §3): a host no kind covers counts as multi-tenant and leaves every
  // sandbox; the owner is told which, to classify them in config.yaml (a host under `company.domains` gets
  // its own line, and an internal host outside them is named: a possible typo). Logged at every start, told
  // once per distinct note across restarts; a start with nothing to say clears it, so a return is told.
  {
    const kinds = config.persona.sessions.hostKinds;
    const listed = [
      ...config.persona.sessions.internalHosts,
      ...config.persona.sessions.docHosts,
      ...repos.current().flatMap((r) => r.hosts),
    ];
    const text = floorNote(listed, kinds, {
      domains: config.persona.company.domains,
      internalHosts: config.persona.sessions.internalHosts,
      internalHostsKey: `sessions.${internalHostsKey(config.persona.sessions)}`,
    });
    if (text !== undefined) {
      log(`network floor: ${text}`);
      if (b.onceNotices.claim("floor-note", text)) notices.publish("owner.notice", { text });
    } else b.onceNotices.clear("floor-note");
  }
  // Write grants (owner sessions, 2026-11-18): the owner's tap on a grant card widens an owner session's
  // write scope; fushid records the grant, never a session.
  const writeGrants = new WriteGrants({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    home: homedir(),
    fushiHome: paths.home,
    scopeChanged: (sessionId) => notices.publish("session.writeScopeChanged", { sessionId }),
    // Safeguards §3: a grant tapped after the session was marked is decided again.
    outside: (sessionId) => getSession(db, sessionId)?.outsideContent ?? true,
    // Safeguards §4: the owner's trusted folders, which no session writes.
    trusted: () => trustedFolders({ persona: config.persona, paths }, homedir()),
    log,
  });
  // The workspace tools (2026-11-18): live facts about FUSHI's repos and trees for sessions, and the repo
  // changes an owner session asks for, made by fushid after the owner's tap.
  const workspace = new Workspace({
    repos,
    clones,
    coding: {
      treeFacts: () => coding.treeFacts(),
      closeTree: (worktreeId, by) => coding.closeTree(worktreeId, by),
    },
    reposFile: paths.reposFile,
    fushiHome: paths.home,
    internalHosts: () => hosts.internalHosts(),
    sessionWritable: () => [
      "/tmp",
      tmpdir(),
      paths.sessionsDir,
      paths.shellTmpDir,
      paths.worktreesDir,
      ...liveGrants(db).map((g) => g.folder),
    ],
  });
  // The sticker library (src/core/stickers): each sticker described once from its frames by the small
  // model on the router's host options; a real person in one asks the owner, by a card in their DM.
  const tmpDir = join(paths.runDir, "tmp", paths.persona);
  // Safeguards §2.8: one image tool for every decode (`view_image`'s and `send_image`'s), `sips` under its
  // Seatbelt sandbox, which never reads FUSHI's runtime home (its secrets, registry and persona) but the
  // call's own temp folder.
  const imageToolOptions = { secrets: () => lifecycle.secrets, readDenies: [realpathHome(paths.home)] };
  const imageTool = platformImageTool(imageToolOptions);
  // The same sandbox for the sticker library's ffmpeg and `sips` (other people's animated stickers).
  const imageRunner = sandboxedRunner({ ...imageToolOptions, timeoutMs: FRAMES_TIMEOUT_MS });
  const stickers = new StickerLibrary({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    adapter: live.current,
    frames: new StickerFrames({
      tmpDir,
      secrets: () => lifecycle.secrets,
      ffmpeg: findFfmpeg(),
      run: imageRunner,
    }),
    model: b.modules.runtime.stickerModel({
      secrets: () => lifecycle.secrets,
      never: b.neverPassed,
      configDir: paths.claudeConfigDir,
      cwd: join(paths.personaDir, "router"),
      onStderr: (t) => log(`sticker model: ${t.trim().slice(0, 300)}`),
      log,
    }),
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    ownerTenant: () => acl().owner.tenantId,
    chatName: async (chatId) => {
      const a = live.current();
      if (!a) return undefined;
      try {
        const m = await a.membership(chatId, { maxAgeMs: 60_000 });
        if (m.kind === "dm") return m.peerId === acl().owner.id ? "your DM" : "a DM";
        return (await a.groupMetadata(chatId, acl().owner.tenantId)).name || undefined;
      } catch {
        return undefined;
      }
    },
    // "Also OK to send in": the allowlisted groups FUSHI is in, by name; none with people from outside.
    groups: async () => {
      const a = live.current();
      if (!a) return [];
      const out: Array<{ chatId: string; name: string }> = [];
      for (const c of acl().chats) {
        try {
          const meta = await a.groupMetadata(c.id, acl().owner.tenantId);
          if (meta.outsideMembers === 0) out.push({ chatId: c.id, name: meta.name || c.id });
        } catch {}
      }
      return out;
    },
    log,
  });
  const memory = new PersonaMemory({
    ...(b.now ? { now: b.now } : {}),
    db,
    dir: paths.memoryDir,
    approvals,
    repos: () => repos.current(),
    secrets: () => lifecycle.secrets,
    adapters: b.adapterNames,
    styleMaxChars: config.persona.sessions.styleEntryMaxChars,
    audit,
    redact,
    onApprovalOutcome: (sessionId, note) => notices.publish("approval.outcome", { sessionId, note }),
  });
  const ownSends = {
    recordOwn: (chatId: string, messageId: string, sessionId: string | undefined, text: string) =>
      notices.publish("chat.ownSent", { chatId, messageId, sessionId, text }),
  };
  // T11: topics. The Linker is the only code that creates, links, merges or relates topics; sessions only
  // read, add and suggest. T14: the packs' policy behind the TopicPolicy port (alert keys, ID anchors).
  const topicPolicy = packs.topicPolicy;
  const linker = new TopicLinker({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    acl,
    config: () => config.persona.topics,
    episodeIdleDays: () => config.persona.routing.episodeIdleDays,
    policy: topicPolicy,
    owner: ownerDm,
    out: ownerNotices,
    sessions: { addNote: (sessionId, note) => sessions.addNote(sessionId, note) },
    chatName: (chatId) => getGroup(db, chatId)?.name || undefined,
    log,
  });
  const personNames = async (
    ids: readonly string[],
    chatId: string,
  ): Promise<ReadonlyMap<string, string>> => {
    const a = live.current();
    const names = new Map<string, string>();
    const name =
      a?.capabilities.memberNames && a.personName
        ? a.personName.bind(a)
        : a?.capabilities.contactLookup && a.lookupPerson
          ? async (id: string) => (await a.lookupPerson?.(id))?.name
          : undefined;
    if (!name) return names;
    await Promise.all(
      ids.slice(0, 20).map(async (id) => {
        const n = await name(id, { chatId }).catch(() => undefined);
        if (n) names.set(id, n);
      }),
    );
    return names;
  };
  // T17: the eval suite's store, the live Recorder (session turns' typed-tool calls only: the scheduler's
  // and the desk's runs pass no tap) and the save card. `evals.record` is read live.
  const evalsRecording = () => personaLive.current().evals.record;
  const evalStore = new EvalStore(paths.evalsDir);
  const recorder = new Recorder({
    ...(b.now ? { now: b.now } : {}),
    store: evalStore,
    enabled: evalsRecording,
    audit,
    notifyOwner: (text) => void ownerDm.send({ form: "text", text }),
    log,
  });
  const evalCards = new EvalCards({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    acl,
    owner: ownerDm,
    out: ownerNotices,
    store: evalStore,
    enabled: evalsRecording,
    quietMs: () => (personaLive.current().routing.chatWindowMinutes ?? 30) * 60_000,
    chatInfo: (chatId) => {
      const name = getGroup(db, chatId)?.name;
      return name ? { name } : {};
    },
    personNames,
    adapters: b.adapterNames,
    log,
  });
  const sessionSkills: SessionSkills = {
    forSession: (i) => packs.sets.forSession(i),
    mismatch: ({ sessionId, profile, problems }) =>
      void ownerDm.send({
        form: "text",
        text: `Session ${sessionId} (${profile}) was ended before its first turn: it loaded what its lock doesn't list (${problems.join("; ").slice(0, 600)}).`,
      }),
  };
  // T17 phase B: eval runs, inside fushid on their own temporary registries (Q1), started over the console.
  const evals = evalRuns({
    db,
    hub,
    audit,
    store: evalStore,
    paths,
    persona: () => config.persona,
    tools: manifest,
    repos: () => repos.current(),
    secrets: () => lifecycle.secrets,
    runtime: b.modules.runtime,
    adapters: b.adapterNames,
    neverPassed: b.neverPassed,
    memory,
    library: () => packs.access.library(),
    topicPolicy: packs.topicPolicy,
    packDirs: () => packs.dirs,
    skills: sessionSkills,
    packs: () => packs.load.packs.map((p) => ({ name: p.name, version: p.version, hash: p.hash })),
    lock: () => packs.lock.current().stamp,
    readRoots: () => [
      paths.sourcesDir,
      bundledPacksDir(),
      join(paths.home, "packs"),
      join(paths.personaClaudeDir, "skills"),
    ],
    ...(b.commit ? { commit: b.commit } : {}),
    log,
  });
  const people = new PeopleAccess({
    notes: b.people,
    adapter: live.current,
    groups: () => acl().chats.map((c) => c.id),
  });
  // Safeguards §5: the quarantined researcher, a throwaway run per question on the runtime module's research
  // model (no sessions row): its web public only, its caps counted in the audit log.
  const researchModel = b.modules.runtime.researchModel?.({
    secrets: () => lifecycle.secrets,
    never: b.neverPassed,
    configDir: paths.claudeConfigDir,
    cwd: join(paths.personaDir, "research"),
    onStderr: (t) => log(`research model: ${t.trim().slice(0, 300)}`),
    log,
  });
  // Offered only once the owner turned it on and named your organisation's domains (its fetches run inside
  // your organisation's network), or said this machine has no internal network (`research.internalNetwork:
  // false`); otherwise the owner hears why once (per reason), and `fushi doctor` says it.
  const researchReady = researchReadiness(config.persona);
  // The deprecated `research.companyDomains` is read as part of `company.domains`; the owner hears once to
  // move it.
  if (config.persona.research.companyDomains !== undefined) {
    log(
      "config: research.companyDomains is deprecated, read as part of company.domains: `fushi config migrate` moves it",
    );
    tellCompanyDomainsAliasOnce({
      db,
      audit,
      persona: config.persona,
      tell: (text) => notices.publish("owner.notice", { text }),
    });
  }
  if (!researchReady.offered && researchModel) {
    log(`research: not offered: ${researchReady.missing}`);
    const told = db
      .prepare("SELECT 1 FROM audit WHERE kind = 'research.off' AND reason = ? LIMIT 1")
      .get(researchReady.missing);
    if (!told) {
      audit.write({ actor: "fushid", kind: "research.off", decision: "told", reason: researchReady.missing });
      notices.publish("owner.notice", { text: researchOffLine(researchReady.missing) });
    }
  }
  const researcher =
    researchModel && researchReady.offered
      ? new Researcher({
          ...(b.now ? { now: b.now } : {}),
          db,
          audit,
          model: researchModel,
          web: () => ({
            companyDomains: config.persona.company.domains,
            internalHosts: config.persona.sessions.internalHosts,
            privateHosts: config.persona.sessions.hostKinds.private,
            credentialedHosts: config.persona.sessions.hostKinds.credentialed,
          }),
          secrets: () => lifecycle.secrets.values(),
        })
      : undefined;
  // Safeguards §5: a tainted owner session's own research questions, on one card in the owner's DM; on Run
  // all each runs through the researcher and the answers go back to that session as a fushid turn.
  const researchCards = researcher
    ? new ResearchCards({
        ...(b.now ? { now: b.now } : {}),
        db,
        audit,
        owner: ownerDm,
        out: ownerNotices,
        ownerId: () => acl().owner.id,
        secrets: () => lifecycle.secrets.values(),
        ask: (a) => researcher.ask(a),
        room: (sessionId, chatId, n) => researcher.room(sessionId, chatId, n),
        open: (sessionId) => {
          const row = getSession(db, sessionId);
          return (
            row !== undefined &&
            row.status !== "closed" &&
            row.status !== "stopped" &&
            offers(row.profile, "research")
          );
        },
        deliver: (sessionId, text, dedupId) => {
          const row = getSession(db, sessionId);
          if (!row) return "gone";
          const r = sessions.resumeFor(sessionId, {
            dedupId,
            chatId: row.chatId,
            chatKind: "dm",
            sender: "fushid",
            senderIsOwner: false,
            text,
            receivedAt: (b.now ?? (() => new Date()))().toISOString(),
          });
          return r === "gone" ? "gone" : "delivered";
        },
        log,
      })
    : undefined;
  // Safeguards §7 step 4: at start, the process groups the last fushid's sessions left that its sweep can't
  // judge (leaderless, unwatched too long) go on one card in the owner's DM: End one, or Leave them.
  const leftovers = new LeftoverCards({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    connected: () => live.current()?.connection().connected === true,
    redact,
    drop: (pgid) => sessions.leftoverDecided(pgid),
    log,
  });
  // Trust this (owner decision 2026-12-12): when only the owner's own uploads marked a DM conversation, the
  // owner may vouch for them on one card; the session manager re-checks the tap and restarts the session clean.
  const trustCards = new TrustCards({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    owner: ownerDm,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    apply: (t) => sessions.trustUploads(t),
    line: (m) => ownerDm.send(m),
    log,
  });
  const sessions = new SessionManager({
    ...(b.now ? { now: b.now } : {}),
    ...(b.killGroup ? { killGroup: b.killGroup } : {}),
    // Owner decision 2026-12-15: a conversation resuming on another release is told so; an owner session
    // knowing none of the owner's links takes them from the owner's typed messages stored for its chat.
    ...(b.version ? { version: b.version } : {}),
    ownerId: () => acl().owner.id,
    leftovers,
    trust: trustCards,
    ...(b.shell ? { sessionEnv: (profile, mark) => b.shell?.forSession(profile, mark) } : {}),
    // T20: sessions run on the module map's runtime (the Claude Agent SDK), behind the runtime port.
    runtime: b.modules.runtime.sessions(),
    adapters: b.adapterNames,
    neverPassed: b.neverPassed,
    db,
    hub,
    topics: linker,
    audit,
    approvals,
    memory,
    paths,
    persona: config.persona,
    repos: () => repos.current(),
    reposInvalid: () => repos.invalid(),
    secrets: () => lifecycle.secrets,
    manifest,
    // Safeguards §4: `sessions.taint`'s `<pack>/<tool>` keys match by the pack each tool came from.
    packOf: packs.packOf,
    // Skills §4c: an alias an enum argument takes runs as its canonical value.
    aliases: argAliases,
    // Repo clones: the Gate before a typed tool reads a repo (a missing commit fetched, `fresh` refs).
    gate: (spec, args) => gateCall(clones, spec, args),
    // Owner decision 2026-11-30: a failed tool's session hears when none of its hosts is reachable.
    reachability,
    // Owner decision 2026-12-10: a failure FUSHI's own signals put down to its setup gets FUSHI's words.
    toolHealth: packs.health,
    // T17: each session call's typed-tool input and raw output, recorded by data class.
    recorder,
    // `chat_history`: the session's own chat, through the adapter's history read.
    chatLog: new ChatLog({ ...(b.now ? { now: b.now } : {}), db, acl, adapter: live.current }),
    // Safeguards §5: `research`, from people's own messages; who sent one is the ACL's answer.
    ...(researcher
      ? {
          research: {
            ask: (a) => researcher.ask(a),
            cardLine: (sessionId) => researcher.cardLine(sessionId),
            ...(researchCards ? { card: (a: ResearchCardAsk) => researchCards.ask(a) } : {}),
            from: (chatId, sender) =>
              sender === acl().owner.id
                ? "owner"
                : acl().alertSources.some(
                      (x) => x.id === sender && (x.chats === "all" || x.chats.includes(chatId)),
                    )
                  ? "alert"
                  : "person",
          },
        }
      : {}),
    // Images: a turn's own are attached, others open with `view_image`; temp files under run/tmp/<persona>.
    images: new ImageReader({
      tool: imageTool,
      adapter: live.current,
      acl,
      tmpDir,
      secrets: () => lifecycle.secrets,
      audit,
      stickers: {
        has: (ref) => stickers.has(ref),
        image: (chatId, ref, signal) => stickers.image(chatId, ref, signal),
      },
    }),
    // Safeguards §2.8: `send_image`, an owner session's image into its DM, re-encoded by the platform's
    // image tool (macOS `sips`) under run/tmp/<persona>, uploaded through the adapter's `images` facet; an
    // SVG checked by fushid and rendered by resvg in the same sandbox first.
    imageSend: new ImageSender({
      adapter: live.current,
      tool: imageTool,
      svg: platformSvgTool({ ...imageToolOptions, log }),
      tmpDir,
      audit,
    }),
    // Stickers read as the library describes them; the send rule on every sticker a session sends.
    stickers,
    // `chat_history` names the people in it: the chat's member list (and FUSHI's other groups'), then the
    // directory, all cached by the adapter.
    personNames,
    chat: recordingChatPort(
      outboxChatPort(outbox, () => live.current()?.capabilities, chatOut),
      () => ownSends,
    ),
    // Genericity §4.1.1: the platform's own limit (`fits`) and its detectors, added to the reply checks'.
    platform: () => live.current(),
    notifyOwner: (text) => void ownerDm.send({ form: "text", text }),
    networkHosts: (sessionId) => hosts.sessionHosts(sessionId),
    networkFloor: (sessionId, list) => hosts.floor(sessionId, list),
    hostBlocked: (blocked) => void hosts.blocked(blocked),
    writeGrants,
    workspace,
    skillRequests,
    configRequests,
    packRequests,
    packEditor,
    groupAsks: desk,
    // T12: coding sessions' `draft_mr` and `update_mr`, close hook, card lines, live web hosts and the repo's
    // own settings.
    coding: {
      draftMr: (sessionId, a, signal, approvalId) => coding.draftMr(sessionId, a, signal, approvalId),
      updateMr: (sessionId, a, signal, approvalId) => coding.updateMr(sessionId, a, signal, approvalId),
      pushBranch: (sessionId, signal, approved) => coding.pushBranch(sessionId, signal, approved),
      pushCard: (sessionId, o) => coding.pushCard(sessionId, o),
      mrCard: (sessionId) => coding.mrCard(sessionId),
      mrReview: (sessionId, tool, o) => coding.mrReview(sessionId, tool, o),
      pushReview: (sessionId, o) => coding.pushReview(sessionId, o),
      draftCheck: (sessionId, a) => coding.draftCheck(sessionId, a),
      updateCheck: (sessionId, a) => coding.updateCheck(sessionId, a),
      requestSetup: (sessionId) => coding.requestSetup(sessionId),
      closed: (sessionId, by) => coding.closed(sessionId, by),
      cardLines: (sessionId) => coding.cardLines(sessionId),
      docHosts: () => personaLive.current().sessions.docHosts,
      repoHosts: (id) => repos.get(id)?.hosts ?? [],
      repoWritable: (id) => repos.get(id)?.writable ?? [],
      touched: (sessionId) => coding.touched(sessionId),
      baseCommit: (sessionId) => coding.baseCommit(sessionId),
      commitsSince: (sessionId, from) => coding.commitsSince(sessionId, from),
    },
    // Names from the groups table (as the platform shows them) and the ACL handle, so `post_to_group` matches by name.
    groups: () =>
      acl().chats.map((c) => {
        const name = getGroup(db, c.id)?.name || undefined;
        return {
          chatId: c.id,
          kind: c.kind,
          ...(name ? { name } : {}),
          ...(c.handle ? { handle: c.handle } : {}),
        };
      }),
    // Owner decision 2026-12-14: every group FUSHI knows of, with its status, for `groups_list`.
    groupList: () => groupEntries(acl(), listGroupRows(db)),
    // Owner decision 2026-12-15: a marked post's links checked against the group's recent messages, read
    // with the app's own access, then dropped; a failed read leaves the stored messages alone to count.
    groupHistory: (chatId, o) => {
      const adapter = live.current();
      if (!adapter?.capabilities.historyRead)
        return Promise.reject(new Error("the chat platform can't read history"));
      return adapter.readHistory(chatId, { chatKind: "group", ...o, includeOwn: true });
    },
    stickerKnown: (ref) => stickerKnown(db, ref),
    // `/fushi voice off` and `/fushi stickers off` (T18): config.yaml's `voice`, as the owner last set it.
    voiceOff: () => !b.voice.get().on,
    // The owner's people notes: everything for owner sessions, name/role/team of members for group ones.
    people,
    // `sticker_update`: owner sessions change a sticker of their chat on the owner's own instruction.
    stickerUpdates: new StickerUpdates({ db, audit, library: stickers, people }),
    stickersOff: () => !b.voice.get().stickers,
    // T14: the knowledge tools and marks, the packs' folders for the sandbox, the policy's person checks.
    knowledge: packs.access,
    // Knowledge §2.8: where a named service lives, once per service per session, and `service_lookup`.
    services: serviceHints,
    packDirs: () => packs.dirs,
    // Skills and packs: each session's explicit skills from the lock; a session that loaded others is ended.
    skills: sessionSkills,
    userLevel: (chatId) => userLevelState(db, acl(), chatId).allowed,
    // Owner decision 2026-12-18: an allowed group's session may query with the user-level tools; its replies
    // still show identifiers only where `userLevel` (the per-chat switch) allows.
    userLevelTools: (chatId) => userLevelToolsAllowed(db, acl(), chatId),
    policyIdentifiers: () => packs.load.policy.personPatterns(),
    alertPersons: () => packs.persons.values(),
    turnDone: (t) => notices.publish("session.turnDone", { episodeId: t.episodeId, lastReply: t.lastReply }),
    // T13: job runs end with their turn; the scheduler's tools; a stop or kill cancels follow-ups.
    turnEnded: (t) => {
      void scheduler.turnEnded(t).catch((err: unknown) => log(`scheduler: ${(err as Error).message}`));
      // T17: an incident-context turn makes its episode's save card due after the quiet time.
      evalCards.turnEnded(t);
    },
    scheduling: {
      jobDraft: (ctx, a) => scheduler.jobDraft(ctx, a),
      followUp: (ctx, a) => scheduler.followUp(ctx, a),
      followUpCancel: (ctx, a) => scheduler.followUpCancel(ctx, a),
      jobResult: (ctx, a) => scheduler.jobResult(ctx, a),
    },
    followUps: {
      cancelForSession: (sessionId, reason, emit) => scheduler.cancelForSession(sessionId, reason, emit),
    },
    // The 👀 ack comes off when the turn that handles the message ends (and at a stop or kill).
    clearAcks: (scope, reason, after) => void outbox.clearAcks(scope, reason, after),
    // Upgrades (§2.6, §2.9): a coding turn held for the upgrade, a message dropped after a second crash,
    // and why the last fushid shut down, for the resume note.
    startHeld: (sessionId) => b.upgradeLate.startHeld?.(sessionId),
    ownerLine: (line) => void ownerDm.send(typeof line === "string" ? { form: "text", text: line } : line),
    shutdownWhy: () => shutdownWhy,
    onMisrouted: (sessionId, reason, dedupId) =>
      notices.ask(
        "session.misrouted",
        { sessionId, reason, ...(dedupId !== undefined ? { dedupId } : {}) },
        () => "noted; the router isn't running",
      ),
    log,
  });
  notices.on("approval.outcome", ({ sessionId, note }) => sessions.addNote(sessionId, note));
  // T12: the coding desk's lines in the owner's DM, in the coding session's thread where given (./coding-lines.ts).
  const dmLine = codingDmLine({ db, ownerDm, outbox });
  const coding = new CodingDesk({
    db,
    hub,
    audit,
    upgradeHold: () => b.upgradeLate.hold?.(),
    upgradeHeldBrief: (briefId) => b.upgradeLate.heldBrief?.(briefId),
    repos,
    // A git command in a coding tree whose .git could point elsewhere: refused, audited, told once.
    trees: new Trees({ git: repoGit, refused: reportTreeRefusals({ audit, tell: (line) => dmLine(line) }) }),
    clones,
    host: new CodeHost({ tools: manifest, run: runManifestTool }),
    disk: new DiskGuard({ limits: () => personaLive.current().coding }),
    sessions: {
      start: (spec) => sessions.start(spec),
      kill: (sessionId, by, emit) => sessions.kill(sessionId, by, emit),
      setCodingHold: (held, reason) => sessions.setCodingHold(held, reason),
      addNote: (sessionId, note) => sessions.addNote(sessionId, note),
    },
    owner: ownerDm,
    dmLine,
    out: ownerNotices,
    ownerId: () => acl().owner.id,
    config: () => {
      const p = personaLive.current();
      return { maxCodingSessions: p.sessions.maxCodingSessions, coding: p.coding };
    },
    personaPrefix: `${paths.persona}/`,
    // Clean writers step 3: a sensitive diff too long for its card, written where no session writes.
    reviewsDir: join(paths.home, "reviews"),
    // Clean writers step 5: FUSHI's reviewer, a fresh writer session that reads only the brief and the
    // branch's diff, before every PR step.
    reviewer: new MrReviewer({ model: writerModel, audit, log, ...(b.now ? { now: b.now } : {}) }),
    redact,
    // Setup (coordinator §2.9): steps under their own write-limited sandbox (macOS only in M0).
    setup: {
      runner: platformSetupRunner({ secrets: () => lifecycle.secrets }),
      git: repoGit,
      cachesDir: paths.cachesDir,
      home: homedir(),
      fushiHome: paths.home,
    },
    // Skills and packs: the repo's skills folder and root instructions at the base commit, from git objects.
    repoSnapshot: async (repo, base) => {
      await materialise({
        git: sourceGit,
        gitDir: repo.gitDir,
        dir: repoSnapshotDir(paths.sourcesDir, repo.id, base),
        id: `repo:${repo.id}`,
        plugin: REPO_PLUGIN,
        commit: base,
        ...(repo.skillsDir ? { path: repo.skillsDir } : { tree: false }),
        instructions: true,
      });
    },
    log,
  });
  notices.answer("scheduler.startRun", (spec) => sessions.start(spec));
  notices.answer("scheduler.resume", (q) => sessions.resumeFor(q.sessionId, q.turn));
  notices.answer("scheduler.closeRun", (q) => sessions.kill(q.sessionId, q.by, q.emit));
  notices.answer("scheduler.requestJob", (q) => desk.job(q.from, q.action, q.reason));
  notices.on("session.networkWidened", ({ sessionId }) => sessions.widenNetwork(sessionId));
  notices.on("session.writeScopeChanged", ({ sessionId }) => sessions.writeScopeChanged(sessionId));
  // The small routing model on a prewarmed spare (a person waits for its decision), FUSHI's own config
  // folder, the basics-only env. One spare at most, recycled after 20 minutes parked and replaced unclaimed
  // when its host options change; a failed or short-lived spare backs off a minute (plain queries meanwhile).
  const routeModel = b.modules.runtime.routeModel({
    use: "router",
    secrets: () => lifecycle.secrets,
    never: b.neverPassed,
    configDir: paths.claudeConfigDir,
    cwd: join(paths.personaDir, "router"),
    onStderr: (t) => log(`router model: ${t.trim().slice(0, 300)}`),
    spare: true,
    log,
  });
  const router = new ChatRouter({
    ...(b.now ? { now: b.now } : {}),
    db,
    audit,
    acl,
    config: () => config.persona.routing,
    sessions,
    model: routeModel,
    chat: {
      // Asks, "Closed: …" and the 👀 acks: fushid's own rows, through the membership check.
      send: async (chatId, message, opts) => {
        const r = await outbox.send(
          {
            kind: "chat",
            chatId,
            ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
            ...(opts.inThread ? { inThread: true } : {}),
          },
          message,
          {
            origin: "fushid",
            ...(opts.ownerInstructed ? { ownerInstructed: true } : {}),
          },
        );
        return r.ok ? { ok: true, messageId: r.sent.messageId } : { ok: false, reason: r.reason };
      },
      unack: (chatId, messageId) =>
        void outbox.clearAcks({ kind: "messages", chatId, messageIds: [messageId] }, "routed without a turn"),
    },
    // T14: the packs' ID patterns and alert keys come through the topic policy below (one source of anchors).
    anchorPatterns: () => [],
    topics: {
      policy: topicPolicy,
      prepare: (m) => linker.prepare(m),
      routed: (m, episodeId, prep) => linker.routed(m, episodeId, prep),
      alertOnly: (m) => linker.alertOnly(m),
      share: (m, shared) => linker.share(m, shared),
      ownerLine: (i) => linker.ownerLine(i),
      ownerCreate: (i) => linker.ownerCreate(i),
    },
    // A quoted message the registry doesn't hold: read through the adapter, same chat only.
    readMessage: async (chatId, messageId, chatKind) =>
      live.current()?.readMessage(chatId, messageId, { chatKind }),
    // Owner decision 2026-12-13: under `sessions.ownerDm.whenMarked: keep` the DM routes past `/fushi new`.
    ownerDm: () => config.persona.sessions.ownerDm,
    log,
  });
  notices.on("chat.ownSent", (m) => router.recordOwn(m.chatId, m.messageId, m.sessionId, m.text));
  notices.answer("session.misrouted", (q) => router.misrouted(q.sessionId, q.reason, q.dedupId));
  // The episode's label and summary after each turn (the router reads both): the same small model through
  // the router's mechanism, on plain queries (no parked spare), coalesced and never awaited by a turn.
  const summaryModel = b.modules.runtime.routeModel({
    use: "summary",
    secrets: () => lifecycle.secrets,
    never: b.neverPassed,
    configDir: paths.claudeConfigDir,
    cwd: join(paths.personaDir, "router"),
    onStderr: (t) => log(`summary model: ${t.trim().slice(0, 300)}`),
    spare: false,
    log,
  });
  const refresher = new EpisodeRefresher({ db, model: summaryModel, audit, log });
  notices.on("session.turnDone", (t) => refresher.turnDone(t));
  return {
    approvals,
    desk,
    hosts,
    writeGrants,
    memory,
    sessions,
    routeModel,
    summaryModel,
    refresher,
    router,
    stickers,
    packs,
    serviceIndex,
    argAliases,
    linker,
    scheduler,
    coding,
    skillSources,
    skillManager,
    usageReports,
    repos,
    clones,
    evalStore,
    recorder,
    evalCards,
    evalsRecording,
    evals,
    runManifestTool,
    reachability,
    researcher,
    researchCards,
    leftovers,
    trustCards,
    // `/fushi fix` (owner decision 2026-12-11): `pack_request change`'s planner and tap, for the owner's command.
    packRequests,
    // `daemon.status`'s `research`: only where the runtime can research at all.
    research: researchModel
      ? researchReady.offered
        ? { offered: true, ...(researchReady.note ? { note: researchReady.note } : {}) }
        : { offered: false, missing: researchReady.missing }
      : undefined,
  };
}

/** What the skills command reads and writes: the owner's `/fushi skills …`, and an owner session's requests. */
interface SkillsWiring {
  skillManager: SkillManager;
  skillSources: SkillSources;
  packs: ReturnType<typeof installedPacks>;
  repos: RepoSource;
}

/** Skills and packs: what `/fushi skills` and `fushi skills` show. */
async function skillsOf(s: SkillsWiring) {
  const off = await s.skillManager.offCounts().catch(() => undefined);
  return skillsStatus({
    ...(off ? { off } : {}),
    lock: s.packs.lock.current(),
    ...(() => {
      const why = s.packs.lock.invalid();
      return why ? { lockInvalid: why } : {};
    })(),
    packSkills: s.packs.load.skills.map((sk) => sk.name),
    sets: s.packs.sets,
    sources: s.skillSources,
    codingRepos: s.repos
      .current()
      .filter((r) => r.allow === "code")
      .map((r) => r.id),
  });
}

/** Long answers go as several messages of at most this many lines. */
const SKILLS_CHUNK_LINES = 60;

/**
 * `/fushi skills [available [<source>] | enable <kind> <skill> | disable <kind> <skill> | show <skill> |
 * pin <source> <commit> | check [<source>]]`.
 */
async function skillsCommand(
  s: SkillsWiring,
  args: readonly string[],
  by: string,
): Promise<string | string[]> {
  const [verb, ...rest] = args;
  const read = await skillsRead(s, args, { errors: true });
  if (read !== undefined) return read;
  if ((verb === "enable" || verb === "disable") && rest.length === 2) {
    const [kind, skill] = rest as [string, string];
    const r =
      verb === "enable"
        ? await s.skillManager.enable(kind, skill, by)
        : await s.skillManager.disable(kind, skill, by);
    return r.text;
  }
  if (verb === "pin" && rest.length === 2)
    return s.skillSources.pin(rest[0] as string, rest[1] as string, by);
  if (verb === "check" && rest.length <= 1) {
    const ids = rest.length === 1 ? rest : s.skillSources.configured();
    if (ids.length === 0) return "No skills sources in the persona config (`skills.sources`).";
    const lines: string[] = [];
    // The owner asked: a head is offered whatever it touches.
    for (const id of ids) lines.push(await s.skillSources.check(id as string, { force: true }));
    return lines.join("\n");
  }
  return SKILLS_USAGE;
}

/**
 * The skills command's read verbs (`/fushi skills`, `available [<source>]`, `show <skill>`), for the owner
 * and for an owner session's `skills_list`; undefined for any other argv. `errors`: a source's last failed
 * check shows git's error (the owner's view), or only that it failed (a session's).
 */
async function skillsRead(
  s: SkillsWiring,
  args: readonly string[],
  o: { errors: boolean },
): Promise<string | string[] | undefined> {
  const [verb, ...rest] = args;
  if (verb === undefined)
    return skillsLines(await skillsOf(s), s.skillSources.sourceLines({ errors: o.errors })).join("\n");
  if (verb === "available" && rest.length <= 1) {
    const r = await s.skillManager.available(rest[0]);
    if (!r.ok) return r.text ?? "No such source.";
    const watching = rest[0] ? await s.skillSources.watching(rest[0]) : undefined;
    const lines = [...catalogueLines(r.catalogue), ...(watching ? [watching] : [])];
    const out: string[] = [];
    for (let i = 0; i < lines.length; i += SKILLS_CHUNK_LINES)
      out.push(lines.slice(i, i + SKILLS_CHUNK_LINES).join("\n"));
    return out.length === 1 ? (out[0] as string) : out;
  }
  if (verb === "show" && rest.length === 1) {
    const r = await s.skillManager.show(rest[0] as string);
    return r.ok ? showLines(r).join("\n") : r.text;
  }
  return undefined;
}

const SKILLS_USAGE =
  "Usage: `/fushi skills` · `available [<source>]` · `enable <kind> <skill>` · `disable <kind> <skill>` · `show <skill>` · `pin <source> <commit>` · `check [<source>]` (kinds: owner, coding/<repo>; skills: `<source>:<skill>`, or a bare name for a pack's or the repo's own)";

/**
 * T14: the packs the persona config lists (a bad pack refused whole, fushid running without it), their
 * skills linked into the persona's skills folder, and what reads them: the knowledge tools and marks, the
 * policy's anchors and person fields. Skills and packs: loaded again whenever a pack, the lock or the
 * persona config's list changes (live, never a restart); manifests resolve `{source:<id>}` to the lock's
 * pinned snapshots; each session's explicit skill set comes from the lock; the programs tools run are
 * fingerprinted. The owner is told what loaded when an in-house pack is configured or anything was left out,
 * once per distinct content across restarts.
 */
function installedPacks(
  b: Base,
  ownerDm: OwnerDm,
  fromRepos: {
    repos: () => readonly ResolvedRepo[];
    git: RepoGit;
    out: Pick<ChatOut, "edit">;
  },
) {
  const { db, audit, paths, acl, log } = b;
  const bundled = bundledPacksDir();
  const homePacks = join(paths.home, "packs");
  const notify = (text: string) => void ownerDm.send({ form: "text", text });
  let reloadSoon = (): void => {};
  const lock = new LockSource({
    file: paths.lockFile,
    onInvalid: (message) => {
      audit.write({ actor: "fushid", kind: "lock.invalid", decision: "kept", reason: message.slice(0, 500) });
      notify(`lock.yaml doesn't parse, so the last good lock stays in force: ${message.slice(0, 400)}`);
    },
    onChange: (next, before) => {
      audit.write({
        actor: "fushid",
        kind: "lock.changed",
        decision: "loaded",
        refs: {
          pins: Object.fromEntries(next.pins),
          before: Object.fromEntries(before.pins),
          kinds: Object.keys(next.skills),
        },
      });
      reloadSoon();
    },
  });
  const state: { load: PackLoad; notice: string; stamp: string } = {
    load: undefined as unknown as PackLoad,
    notice: "",
    stamp: "",
  };
  // Safeguards §4: the owner's taint per pack tool (`sessions.taint`, read at start), matched by
  // `<pack>/<tool>` against each load.
  // Empty (`taint: {}`, `tools: {}`) is none: no `daemon.status` field, no report.
  const rawTaint = b.config.persona.sessions.taint?.tools;
  const taintTools = rawTaint && Object.keys(rawTaint).length > 0 ? rawTaint : undefined;
  let packOfLoad: { load: PackLoad; byTool: Map<string, string> } | undefined;
  const packOf = (tool: string): string | undefined => {
    if (packOfLoad?.load !== state.load) {
      const byTool = new Map<string, string>();
      for (const p of state.load.packs) for (const t of p.tools) byTool.set(t.name, p.name);
      packOfLoad = { load: state.load, byTool };
    }
    return packOfLoad.byTool.get(tool);
  };
  const sets = new SkillSets({
    lock: () => lock.current(),
    sourcesDir: paths.sourcesDir,
    packSkills: () => state.load.skills.map((sk) => sk.name),
    personaSkillsDir: join(paths.personaClaudeDir, "skills"),
    repoSnapshot: (repoId, base) => readSnapshot(repoSnapshotDir(paths.sourcesDir, repoId, base)),
    tampered: (info) => {
      audit.write({ actor: "fushid", kind: "skills.tampered", decision: "refused", refs: { dir: info.dir } });
      notify(`A skills snapshot changed after fushid wrote it, so it isn't used: ${info.dir}`);
    },
  });
  const secretValues = (): Iterable<string> => {
    try {
      return loadSecrets(paths.secretsDir, paths.secretsFile)?.values() ?? [];
    } catch {
      return [];
    }
  };
  const doLoad = (
    override?: { id: string; snap: SnapshotInfo },
    stageAt?: { name: string; dir: string },
  ): PackLoad => {
    const names = b.personaLive.current().packs;
    return loadPacks({
      names: stageAt && !names.includes(stageAt.name) ? [...names, stageAt.name] : names,
      bundledDir: bundled,
      homeDir: homePacks,
      ...(stageAt ? { stageAt } : {}),
      reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
      handles: new Set(acl().chats.flatMap((c) => (c.handle ? [c.handle] : []))),
      secrets: secretValues(),
      identifiers: [
        ...builtinIdentifiers(b.adapterNames),
        ...compileIdentifiers(b.personaLive.current().replies.identifierPatterns),
      ],
      sources: {
        dir: paths.sourcesDir,
        resolve: (id) => {
          if (override?.id === id) return override.snap;
          const pin = lock.current().pins.get(id);
          return pin ? sets.snapshot(id, pin) : undefined;
        },
      },
    });
  };
  const persons = new AlertPersons();
  const isAlertSource = (sender: string, chatId: string) =>
    acl().alertSources.some((a) => a.id === sender && (a.chats === "all" || a.chats.includes(chatId)));
  // CLI version drift (owner decision 2026-12-01): the programs the tools run, their hashes and versions.
  const fingerprints = new ToolFingerprints({
    db,
    audit,
    notify,
    notices: b.onceNotices,
    secrets: () => b.lifecycle.secrets,
    // A probe reads, runs from and writes in FUSHI's runtime home as a tool does: none of it.
    homes: { home: homedir(), fushiHome: b.paths.home },
    // A probe writes in none of the owner's PATH folders either (round 6: it had no owner PATH).
    ownerPath: () => ownerPathOf(b.shell),
    log,
    ...(b.now ? { now: b.now } : {}),
  });
  // This install's log readers: its reader ID and the live readers' pids, in FUSHI's home, so a start stops
  // only readers this install left (src/core/manifests/denials.ts).
  const readers = new ReaderRecord(join(b.paths.runDir, "tool-health"));
  // Tool health (owner decision 2026-12-10): each tool's check at load and when its program changes, a
  // failure's diagnosis (a `log stream` of its own, then stopped), FUSHI's words to the session and the owner.
  const health = new ToolHealth({
    db,
    audit,
    notify,
    notices: b.onceNotices,
    version: b.version,
    homes: { home: homedir(), fushiHome: b.paths.home },
    ownerPath: () => ownerPathOf(b.shell),
    packOf: (tool) => {
      const name = packOf(tool);
      if (name === undefined) return undefined;
      const hash = state.load.tools.find((t) => t.name === tool)?.packHash;
      return { name, ...(hash !== undefined ? { hash } : {}) };
    },
    tools: () => state.load.tools,
    // As a session's call runs, for fushid: the real sandbox, audited under the diagnosis's own kind.
    run: (spec, args, r) =>
      runTool(spec, args, {
        // What the run may read: a check, no repo; a re-run, only what its call could (a group's are fewer).
        repos: r.repos,
        secrets: b.lifecycle.secrets,
        audit: { write: (row) => audit.write({ ...row, kind: r.kind }) },
        actor: "fushid",
        signal: r.signal,
        homes: { home: homedir(), fushiHome: b.paths.home },
        ownerPath: ownerPathOf(b.shell),
        log,
        signals: r.signals,
        tagged: r.tagged,
        // A re-run of the same call: exactly as it ran (aliases resolved), never rebuilt.
        ...(r.built ? { built: r.built } : {}),
      }),
    openStream: openDenialStream({ secrets: () => b.lifecycle.secrets, record: readers }),
    // A call of a tool FUSHI can't otherwise diagnose runs with its own log reader (config.yaml, read live).
    captureCalls: () => process.platform === "darwin" && b.personaLive.current().toolHealth.captureCalls,
    // `tool_health` keeps keyed hashes of what a tool met, never the paths or hosts themselves.
    secret: () => fingerprintKey(db),
    stopped: () => isStopped(db),
    log,
    ...(b.now ? { now: b.now } : {}),
  });
  /** The programs' check; `changed`: the hourly one, whose changed programs' tools run their checks again. */
  // A reader a fushid killed hard left behind (no exit hook ran) is stopped now (src/core/manifests/denials.ts).
  if (b.checkPrograms)
    void sweepLeftoverStreams({ record: readers }).then(
      (pids) => {
        if (pids.length > 0) log(`tool health: stopped ${pids.length} log reader(s) a previous fushid left`);
      },
      () => {},
    );
  const checkPrograms = (changed = false) =>
    void fingerprints
      .check(state.load)
      .then((c) => {
        const tools = [...new Set(c.changes.flatMap((x) => x.tools))];
        if (changed && tools.length > 0) return health.checkAll(tools);
      })
      .catch((err: unknown) => log(`packs: programs not checked: ${(err as Error).message}`));
  let topicPolicy = packTopicPolicy(new Policy([]), { persons });
  // A pack file's old name for a key or role is read as the new one: one log line each per fushid process,
  // however often the packs reload.
  const renamedLogged = new Set<string>();
  const apply = (load: PackLoad, first: boolean) => {
    const before = first ? undefined : state.load;
    state.load = load;
    for (const r of load.renamed) {
      const line = `pack ${r.pack}: ${r.where} uses \`${r.old}\`, the old name of \`${r.now}\`, read as it: rename it once you won't go back to a release older than this one (an older one refuses the new name)`;
      if (renamedLogged.has(line)) continue;
      renamedLogged.add(line);
      log(line);
    }
    // A pack.yaml without `schemaVersion` is read as 1 (genericity plan §4.4): the owner hears once per pack,
    // across restarts (slot `pack-schema:<name>`); a pack that later says its version clears the slot.
    const unversioned = new Set(load.unversioned);
    for (const p of load.packs) {
      const slot = `pack-schema:${p.name}`;
      if (!unversioned.has(p.name)) {
        b.onceNotices.clear(slot);
        continue;
      }
      if (!b.onceNotices.claim(slot, "absent")) continue;
      const line = unversionedPackLine(p.name);
      log(`packs: ${line}`);
      notify(line);
    }
    for (const p of load.packs) {
      const was = before?.packs.find((x) => x.name === p.name);
      if (was?.hash === p.hash) continue;
      audit.write({
        actor: "fushid",
        kind: "packs.loaded",
        decision: "loaded",
        refs: {
          pack: p.name,
          version: p.version,
          hash: p.hash,
          tools: p.tools.length,
          skills: p.skills.length,
          docs: p.docs,
          alertSources: p.alertSources,
          ...(p.executables.length > 0 ? { executables: p.executables.slice(0, 20) } : {}),
          ...(p.scripts.length > 0 ? { scripts: p.scripts.slice(0, 20) } : {}),
          refusedDocs: load.refusedDocs.filter((d) => d.id.startsWith(`${p.name}/`)).map((d) => d.id),
          unmatchedAudience: load.unmatchedAudience.filter((u) => u.id.startsWith(`${p.name}/`)),
          ...(first ? {} : { live: true }),
        },
      });
    }
    for (const r of load.refused)
      if (!before?.refused.some((x) => x.name === r.name && x.reason === r.reason))
        audit.write({
          actor: "fushid",
          kind: "packs.refused",
          decision: "refused",
          reason: r.reason,
          refs: { pack: r.name },
        });
    try {
      // The app folder too: a link into another version's slot (`app/<sha>/packs/…`) is fushid's, moved to
      // this slot's packs now; left alone, it breaks when the deploy prunes that slot (live bug, 2026-11-15).
      const links = linkSkills(join(paths.personaClaudeDir, "skills"), load.skills, [
        bundled,
        homePacks,
        paths.appDir,
      ]);
      if (links.linked.length + links.removed.length + links.shadowed.length > 0)
        audit.write({ actor: "fushid", kind: "packs.skills", decision: "linked", refs: { ...links } });
    } catch (err) {
      log(`packs: skills not linked: ${(err as Error).message}`);
    }
    try {
      persons.rebuild(db, load.policy, isAlertSource);
    } catch (err) {
      log(`packs: alert person fields not rebuilt: ${(err as Error).message}`);
    }
    topicPolicy = packTopicPolicy(load.policy, { persons });
    // In the background: each probe may take its few seconds.
    if (b.checkPrograms) {
      checkPrograms();
      void health
        .checkAll()
        .catch((err: unknown) => log(`packs: tools not checked: ${(err as Error).message}`));
    }
    const names = b.personaLive.current().packs;
    const inHouse = names.some((n) => n !== "git" && n !== "knowledge");
    const problems =
      load.refused.length + load.refusedDocs.length + load.docNotes.length + load.unmatchedAudience.length;
    const notice = packNotice(load);
    // Logged at every start (and at a reload that changes it); DMed once per distinct content, across
    // restarts (slot `packs-loaded`). The notice is its own signature: the packs with their versions, the
    // counts, each refused pack with its reason, and the docs' problems, so a change in any of them, a newly
    // refused pack first, is told again. One not told (nothing wrong, no in-house pack) is forgotten.
    if (notice !== "" && (first || notice !== state.notice))
      for (const line of notice.split("\n")) log(`packs: ${line}`);
    if (notice !== "" && (inHouse || problems > 0)) {
      if (b.onceNotices.claim("packs-loaded", notice)) notify(first ? notice : `Packs reloaded.\n${notice}`);
    } else b.onceNotices.clear("packs-loaded");
    state.notice = notice;
    // An override whose pack or tool is gone, whose `clean` hash drifted, or that names a passthrough tool:
    // the owner hears once per problem (each fails closed), when a start or a reload brings a new or changed
    // one; the record (slot `taint:<key>`, `kind:hash:detail`) outlives a restart. One that resolves is
    // forgotten, so it is told again if it comes back.
    {
      const report = taintTools ? taintReport(taintTools, load) : undefined;
      const problems = report?.problems ?? [];
      const fresh = problems.filter((p) =>
        b.onceNotices.claim(`taint:${p.key}`, `${p.kind}:${p.hash ?? ""}:${p.detail}`),
      );
      const keys = new Set(problems.map((p) => `taint:${p.key}`));
      for (const slot of b.onceNotices.told("taint:")) if (!keys.has(slot)) b.onceNotices.clear(slot);
      if (report && fresh.length > 0) {
        audit.write({
          actor: "fushid",
          kind: "taint.config",
          decision: "ignored",
          refs: {
            problems: fresh.map((p) => ({ key: p.key, kind: p.kind, ...(p.hash ? { hash: p.hash } : {}) })),
          },
        });
        notify(taintNotice({ active: report.active, problems: fresh }));
      }
    }
  };
  /** What a reload depends on: the list, the lock, and every file of the listed home packs. */
  const stampNow = () => {
    const names = b.personaLive.current().packs;
    const parts = [names.join(","), lock.current().stamp];
    for (const n of names) if (!BUNDLED_PACKS.has(n)) parts.push(treeStamp(join(homePacks, n)));
    return parts.join("|");
  };
  apply(doLoad(), true);
  state.stamp = stampNow();
  // A pack install holds the live reload from its swap until the restart (config-requests §3.3): the new
  // version's tools and policy go live only on its trial, never in the seconds before.
  let held = false;
  const reload = () => {
    if (held) {
      log("packs: reload held: a pack install restarts FUSHI shortly");
      return;
    }
    state.stamp = stampNow();
    apply(doLoad(), false);
  };
  let queued = false;
  reloadSoon = () => {
    if (queued || held) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!held && stampNow() !== state.stamp) reload();
    });
  };
  const watch = () => {
    if (held) return;
    try {
      if (stampNow() !== state.stamp) reload();
    } catch (err) {
      log(`packs: reload failed: ${(err as Error).message}`);
    }
  };
  // Knowledge §2.8: `from` docs and repos' own docs read at each repo's read commit; change notices.
  const refs = new KnowledgeRefs({
    db,
    audit,
    git: fromRepos.git,
    repos: fromRepos.repos,
    checks: () => ({
      secrets: secretValues(),
      identifiers: [
        ...builtinIdentifiers(b.adapterNames),
        ...compileIdentifiers(b.personaLive.current().replies.identifierPatterns),
        ...state.load.policy.personPatterns(),
      ],
    }),
    owner: ownerDm,
    out: fromRepos.out,
    ownerId: () => acl().owner.id,
    ...(b.now ? { now: b.now } : {}),
    notices: b.onceNotices,
    log,
  });
  const access = new KnowledgeAccess({
    library: () => state.load.library,
    marks: new KnowledgeMarks(db),
    audit,
    acl,
    outsideMembers: (chatId) => getGroup(db, chatId)?.outsideMembers ?? 0,
    refs,
  });
  /** The dry validation before a pin: the tools that use `id` load with `snap` exactly as they do now. */
  const validate = (id: string, snap: SnapshotInfo): string[] => {
    const now = state.load;
    const next = doLoad({ id, snap });
    const problems: string[] = [];
    const using = new Set(now.scripts.filter((x) => x.source === id).map((x) => x.tool));
    for (const r of next.refused)
      if (!now.refused.some((x) => x.name === r.name)) problems.push(`pack ${r.name}: ${r.reason}`);
    for (const t of using) if (!next.tools.some((x) => x.name === t)) problems.push(`tool ${t} doesn't load`);
    return problems;
  };
  return {
    get load() {
      return state.load;
    },
    /** The live load with pack `name` read from the folder `dir` (a pack install's plan). */
    loadOne: (name: string, dir: string) => doLoad(undefined, { name, dir }),
    homeDir: homePacks,
    /** The live reload, held by a pack install from its swap until the restart. */
    hold: {
      pause: () => {
        held = true;
      },
      resume: () => {
        held = false;
      },
    },
    packOf,
    /** `daemon.status`: the overrides against the packs loaded now; undefined with none configured. */
    taint: () => (taintTools ? taintReport(taintTools, state.load) : undefined),
    access,
    refs,
    persons,
    lock,
    sets,
    validate,
    reload,
    watch,
    /** CLI version drift: the last check, a check now (`daemon.programCheck`), the hourly one, the stop. */
    programs: {
      last: () => fingerprints.last(),
      checkNow: () => fingerprints.check(state.load),
      tick: () => checkPrograms(true),
      close: () => fingerprints.close(),
    },
    /** Tool health (src/core/packs/health.ts): sessions' failures, `pack_request`, status, the stop. */
    health,
    get dirs() {
      return { bundled, knowledge: state.load.knowledgeDirs };
    },
    // T11's TopicPolicy port, backed by the packs' policy in force (alert keys, ID patterns, incident rooms; person fields kept).
    topicPolicy: {
      idAnchors: (text: string) => topicPolicy.idAnchors(text),
      alertKeys: (a: Parameters<TopicPolicy["alertKeys"]>[0]) => topicPolicy.alertKeys(a),
      incidentRoom: (s: Parameters<NonNullable<TopicPolicy["incidentRoom"]>>[0]) =>
        topicPolicy.incidentRoom?.(s),
    } satisfies TopicPolicy,
  };
}

/** A cheap stamp of a folder's files (names, sizes, mtimes); "missing" when it isn't there. */
function treeStamp(dir: string): string {
  const parts: string[] = [];
  const visit = (abs: string, depth: number) => {
    if (depth > 12 || parts.length > 10_000) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      parts.push(`${abs}:missing`);
      return;
    }
    for (const e of entries) {
      const a = join(abs, e.name);
      if (e.isDirectory()) visit(a, depth + 1);
      else
        try {
          const st = statSync(a, { bigint: true });
          parts.push(`${a}:${st.size}:${st.mtimeNs}`);
        } catch {}
    }
  };
  visit(dir, 0);
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex").slice(0, 16);
}

/** The runtime home by its real path (Seatbelt judges real paths); as given when it can't be resolved. */
function realpathHome(home: string): string {
  try {
    return realpathSync(home);
  } catch {
    return home;
  }
}
