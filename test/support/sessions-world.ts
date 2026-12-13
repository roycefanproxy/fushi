// The world of the T7 sessions tests, test/sessions-*.test.ts: a fake Agent SDK, a fake chat port, the
// session manager and its harness, and the turn helpers. Split over files so they run in parallel.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { EventMessage } from "../../protocol/v1.ts";
import type {
  Capabilities,
  CardToken,
  OutboundMessage,
  ProgressHandle,
  ProgressOptions,
  ProgressSummary,
  ProgressView,
} from "../../src/core/adapter/contract.ts";
import { Approvals } from "../../src/core/approvals/index.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import { resolvePaths } from "../../src/core/config/load.ts";
import { PersonaConfig, type ResolvedRepo } from "../../src/core/config/schema.ts";
import { parseToolsYaml } from "../../src/core/manifests/schema.ts";
import { EventHub } from "../../src/core/protocol/hub.ts";
import { type Db, getSession } from "../../src/core/registry/index.ts";
import {
  type ChatPort,
  type ComposedTurn,
  PersonaMemory,
  SessionManager,
  type TurnDone,
} from "../../src/core/sessions/index.ts";
import type { SessionManagerOptions } from "../../src/core/sessions/manager.ts";
import { claudeRuntime } from "../../src/runtimes/claude/index.ts";
import { ManualClock } from "./clock.ts";
import { type FakeQuery, FakeSdk, init, success, until } from "./fake-sdk.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./modules.ts";
import { migratedRegistry } from "./registry.ts";

export const AT = "2026-11-12T10:00:00.000Z";
export const OWNER = "lark:owner";
export const DM = "lark:oc_dm";
export const GROUP = "lark:oc_group";
export const ALICE = "lark:alice";
export const SECRET = "s3cr3t-value-123";

export const CAPS: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  editInPlace: { minIntervalMs: 0, maxEdits: 20 },
  reactions: true,
  stickers: true,
  askerOnly: false,
  membershipLookup: true,
  botMenu: false,
  topNotice: false,
  pins: true,
  historyRead: true,
  dmByPersonId: true,
  progressCards: { minIntervalMs: 0 },
  attachmentRead: false,
};

export class FakeChat implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage; replyTo?: string }> = [];
  readonly edits: Array<{ messageId: string; message: OutboundMessage }> = [];
  /** Sends and progress-card calls in order: `send`, `open`, `update`, `close`. */
  readonly log: string[] = [];
  readonly cards: Array<{
    op: "open" | "update" | "close";
    chatId: string;
    view?: ProgressView;
    summary?: ProgressSummary;
    /** An `open`'s Stop button token. */
    stop?: CardToken;
    /** An `open` in a thread: the message it replies to (owner decision 2026-12-13). */
    replyTo?: string;
  }> = [];
  /** The card's collapse fails (the platform refuses the card update). */
  failCollapse = false;
  /** The card's collapse never answers (a hung platform call). */
  hangCollapse = false;
  readonly progress: ChatPort["progress"];
  readonly #caps: Capabilities;
  constructor(withProgress = true) {
    this.#caps = withProgress ? CAPS : { ...CAPS, progressCards: false };
    let n = 0;
    this.progress = withProgress
      ? {
          open: async (chatId: string, view: ProgressView, options?: ProgressOptions) => {
            this.cards.push({
              op: "open",
              chatId,
              view,
              ...(options?.stop ? { stop: options.stop } : {}),
              ...(options?.replyTo && options.inThread ? { replyTo: options.replyTo } : {}),
            });
            this.log.push("open");
            return { chatId, messageId: `lark:om_card${++n}`, ref: `card_${n}` };
          },
          update: async (h: ProgressHandle, view: ProgressView) => {
            this.cards.push({ op: "update", chatId: h.chatId, view });
            this.log.push("update");
            return true;
          },
          close: async (h: ProgressHandle, summary: ProgressSummary) => {
            this.cards.push({ op: "close", chatId: h.chatId, summary });
            this.log.push("close");
            if (this.hangCollapse) await new Promise(() => {});
            return this.failCollapse
              ? { ok: false as const, reason: "card update refused" }
              : { ok: true as const };
          },
        }
      : undefined;
  }
  capabilities(): Capabilities {
    return this.#caps;
  }
  async send(chatId: string, message: OutboundMessage, o: { replyTo?: string }) {
    this.sent.push({ chatId, message, ...(o.replyTo ? { replyTo: o.replyTo } : {}) });
    this.log.push("send");
    return { ok: true as const, messageId: `lark:om_sent${this.sent.length}` };
  }
  async edit(_chatId: string, messageId: string, message: OutboundMessage) {
    this.edits.push({ messageId, message });
    return true;
  }
  texts(): string[] {
    return this.sent.map((s) => (s.message.form === "text" ? s.message.text : s.message.form));
  }
}

export interface Harness {
  db: Db;
  hub: EventHub;
  events: EventMessage[];
  sdk: FakeSdk;
  chat: FakeChat;
  clock: ManualClock;
  approvals: Approvals;
  memory: PersonaMemory;
  mgr: SessionManager;
  paths: ReturnType<typeof resolvePaths>;
  home: string;
  killed: number[];
  audit: AuditLog;
  /** The manager's log lines. */
  logs: string[];
  /** The owner's notices (`notifyOwner`). */
  ownerNotes: string[];
  /** A new manager on the same registry: what a restart of fushid sees. */
  restart(): Harness;
}

export let seq = 0;

export function harness(
  o: {
    persona?: Record<string, unknown>;
    repos?: ResolvedRepo[];
    manifest?: string;
    db?: Db;
    home?: string;
    groups?: Array<{ chatId: string; kind?: string }>;
    turnDone?: (t: TurnDone) => void;
    /** The chat has no progress cards (the fallback: final message only). */
    noProgress?: boolean;
    /** Blocked-host wiring (T7 host access). */
    networkHosts?: (sessionId: string) => readonly string[];
    hostBlocked?: (b: { sessionId: string; hosts: string[]; source: string }) => void;
    /** T10's approval desk for group sessions' `ask_owner` and `brief`. */
    groupAsks?: SessionManagerOptions["groupAsks"];
    /** `chat_history`'s reads. */
    chatLog?: SessionManagerOptions["chatLog"];
    /** Image reads (a turn's own images, `view_image`). */
    images?: SessionManagerOptions["images"];
    /** The sticker library's lines. */
    stickers?: SessionManagerOptions["stickers"];
    /** Skills and packs: each session's skill set, and user-level data per chat. */
    skills?: SessionManagerOptions["skills"];
    userLevel?: SessionManagerOptions["userLevel"];
    report?: FakeSdk["report"];
    onMisrouted?: SessionManagerOptions["onMisrouted"];
    /** Any other manager option (the upgrade's hold and resume hooks). */
    extra?: Partial<SessionManagerOptions>;
    /**
     * Real kills, as fushid's (no test `killGroup`): a start's `reconcileAtStart` checks and ends what the
     * registry's leftover processes are. Only for a `[mac]` test whose processes are its own.
     */
    realKills?: true;
  } = {},
): Harness {
  const home = o.home ?? join(mkdtempSync(join(tmpdir(), "fushi-sess-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const db = o.db ?? migratedRegistry(paths.registryFile);
  const events: EventMessage[] = [];
  const hub = new EventHub(db, { now: () => new Date(AT) });
  hub.add({ deliver: (m) => events.push(m), wants: () => true });
  const secrets = new Map([["LARK_APP_SECRET", SECRET]]);
  const audit = new AuditLog(db, { secretValues: () => secrets.values() });
  const clock = new ManualClock();
  const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const approvals = new Approvals({ db, hub, audit, newId: () => `a${++seq}`, ...timers });
  const sdk = new FakeSdk();
  sdk.report = o.report;
  const chat = new FakeChat(!o.noProgress);
  const logs: string[] = [];
  const ownerNotes: string[] = [];
  const killed: number[] = [];
  let mgr: SessionManager;
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => secrets,
    knownNames: () => ["Alice Tan"],
    repos: () => o.repos ?? [],
    audit,
    onApprovalOutcome: (sid, note) => mgr.addNote(sid, note),
  });
  const manifest = o.manifest ? parseToolsYaml(o.manifest).tools : [];
  mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona: PersonaConfig.parse(o.persona ?? {}),
    repos: () => o.repos ?? [],
    secrets: () => secrets,
    manifest: () => manifest,
    chat,
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OWNER_THING: "x",
      LARK_APP_SECRET: SECRET,
    },
    ...(o.realKills
      ? {}
      : {
          killGroup: (pgid: number) => {
            killed.push(pgid);
            return true;
          },
        }),
    newId: () => `s${++seq}`,
    interruptGraceMs: 5000,
    log: (m) => logs.push(m),
    notifyOwner: (text) => ownerNotes.push(text),
    ...(o.groups ? { groups: () => o.groups ?? [] } : {}),
    ...(o.turnDone ? { turnDone: o.turnDone } : {}),
    ...(o.networkHosts ? { networkHosts: o.networkHosts } : {}),
    ...(o.hostBlocked ? { hostBlocked: o.hostBlocked } : {}),
    ...(o.groupAsks ? { groupAsks: o.groupAsks } : {}),
    ...(o.chatLog ? { chatLog: o.chatLog } : {}),
    ...(o.images ? { images: o.images } : {}),
    ...(o.stickers ? { stickers: o.stickers } : {}),
    ...(o.skills ? { skills: o.skills } : {}),
    ...(o.userLevel ? { userLevel: o.userLevel } : {}),
    ...(o.onMisrouted ? { onMisrouted: o.onMisrouted } : {}),
    ...timers,
    ...(o.extra ?? {}),
  });
  const h: Harness = {
    db,
    hub,
    events,
    sdk,
    chat,
    clock,
    approvals,
    memory,
    mgr,
    paths,
    home,
    killed,
    audit,
    logs,
    ownerNotes,
    restart: () => harness({ ...o, db, home }),
  };
  return h;
}

export let k = 0;
export const dm = (text: string, extra: Partial<ComposedTurn> = {}): ComposedTurn => ({
  dedupId: `d${++k}`,
  chatId: DM,
  chatKind: "dm",
  messageId: `lark:om_${k}`,
  sender: OWNER,
  senderIsOwner: true,
  text,
  receivedAt: AT,
  ...extra,
});
export const grp = (text: string, extra: Partial<ComposedTurn> = {}): ComposedTurn => ({
  dedupId: `d${++k}`,
  chatId: GROUP,
  chatKind: "group",
  groupKind: "team",
  messageId: `lark:om_${k}`,
  sender: ALICE,
  senderIsOwner: false,
  text,
  receivedAt: AT,
  ...extra,
});

export const promptText = (q: FakeQuery, i = 0): string => {
  const c = q.prompts[i]?.message.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

export async function started(
  h: Harness,
  episodeId: string,
  turn: ComposedTurn,
): Promise<{ q: FakeQuery; sid: string }> {
  // A restart at an earlier session's mark (safeguards §4 step 4) happens on the next tick: let it, so its
  // new process isn't taken for this one's.
  await new Promise((r) => setImmediate(r));
  const before = h.sdk.queries.length;
  h.mgr.deliver(episodeId, turn);
  await until(() => h.sdk.queries.length > before && (h.sdk.last.prompts.length ?? 0) > 0);
  const q = h.sdk.last;
  q.emit(init(`sdk-${episodeId}`));
  const sid = h.mgr.sessionOf(episodeId)?.sessionId as string;
  await until(() => getSession(h.db, sid)?.sdkSessionId === `sdk-${episodeId}`);
  return { q, sid };
}

/** A coding session (brief B1 in repo `shop`), its first turn running. */
export async function codingStarted(
  extra: Partial<SessionManagerOptions> = {},
): Promise<{ h: Harness; q: FakeQuery; sid: string }> {
  const root = mkdtempSync(join(tmpdir(), "fushi-code-"));
  const gitDir = join(root, "repo", ".git");
  mkdirSync(gitDir, { recursive: true });
  const home = join(root, "home");
  const repo: ResolvedRepo = {
    id: "shop",
    name: "shop",
    groupRead: true,
    gitDir,
    checkout: join(root, "repo"),
    ownerGitDir: gitDir,
    defaultBranch: "master",
    worktreeDir: join(root, "repo", ".worktrees"),
    branchPrefix: "fushi/",
    allow: "code",
    readOwnerMemory: true,
    worktreeName: "{prefix}-{subject}",
    writable: [],
    hosts: [],
    memoryDir: join(home, "fushi", "personas", "fushi", "repos", "shop", "memory"),
  };
  const h = harness({ repos: [repo], home, extra });
  h.db
    .prepare(
      "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, created_at) VALUES ('b1', ?, 'fix', 'shop', 'master', 'retry', 'tests pass', ?)",
    )
    .run("f".repeat(64), AT);
  const sid = h.mgr.start({
    episodeId: "c1",
    chatId: DM,
    profile: "coding",
    first: [dm("brief B1: fix the retry")],
    coding: {
      briefId: "b1",
      repoId: "shop",
      worktree: join(root, "repo", ".worktrees", "fushi-retry"),
      branch: "fushi/retry",
    },
  });
  await until(() => h.sdk.queries.length === 1 && h.sdk.last.prompts.length === 1);
  const q = h.sdk.last;
  q.emit(init("sdk-c1"));
  return { h, q, sid };
}

export async function finish(h: Harness, q: FakeQuery, sid: string, text = ""): Promise<void> {
  const finished = () =>
    h.events.filter((e) => {
      const s = (e.data as { session?: { sessionId: string; turn: string } }).session;
      return e.event === "session.updated" && s?.sessionId === sid && s.turn === "finished";
    }).length;
  const before = finished();
  current(h, q, sid).emit(success(text));
  await until(() => finished() > before);
}

/**
 * The session's running query: `q`, or the one that resumed it when `q` was closed under a running turn
 * (safeguards §4 step 4: the restart into the tainted variant at the mark).
 */
export function current(h: Harness, q: FakeQuery, sid: string): FakeQuery {
  if (!q.closed) return q;
  const ref = getSession(h.db, sid)?.sdkSessionId;
  return [...h.sdk.queries].reverse().find((x) => !x.closed && x.options.resume === ref) ?? q;
}

/** Waits for the session's process to be restarted from `q` (the restart at the mark), and returns it. */
export async function restarted(h: Harness, q: FakeQuery, sid: string): Promise<FakeQuery> {
  await until(() => current(h, q, sid) !== q);
  return current(h, q, sid);
}

/** Waits in real time (a child process), up to 5 s. */
export async function waitFor(fn: () => boolean): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (fn()) return;
    await sleep(20);
  }
  throw new Error("condition never held");
}

export const evs = (h: Harness, name: string) => h.events.filter((e) => e.event === name);
/**
 * The default `replies.progressAfterMs`: a segment still working this long after its start (the message's
 * arrival, or the previous reply) gets a progress card (long work only).
 */
export const AFTER = 20_000;
/** A live card's line without its elapsed time (`Read file · 3 s` → `Read file`); the view has nothing else. */
export const activityOf = (view: ProgressView | undefined): string | undefined => {
  if (view) assert.deepEqual(Object.keys(view), ["activity"], "a card view is activity only");
  return view?.activity.replace(/ · (\d+ h )?(\d+ min )?\d+ (s|min|h)$/, "");
};

// ---------------------------------------------------------------------------------------------------------
