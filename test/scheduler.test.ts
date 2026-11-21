// T13: the scheduler's journeys (docs/m0/walkthroughs/scheduler.md) and T13's acceptance, with the real
// registry, session manager (on a fake Agent SDK), reply path, approvals store and desk, kill switch and
// intake; a fake chat port, destination check, manifest runner and owner DM. Time is a manual clock: the
// wall clock jumps when the "Mac sleeps", timers don't.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { EventMessage } from "../protocol/v1.ts";
import type { Capabilities, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Intake, type OwnerCommands } from "../src/core/adapter/intake.ts";
import { ApprovalDesk, Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import { KillSwitch } from "../src/core/killswitch/index.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import type { ToolResult } from "../src/core/manifests/run.ts";
import { parseToolsYaml } from "../src/core/manifests/schema.ts";
import { buildHandlers } from "../src/core/protocol/handlers.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  type Db,
  getEpisode,
  getJob,
  getRun,
  getSession,
  idleEpisodes,
  insertJob,
  MIGRATIONS,
  runsOf,
  schemaVersion,
} from "../src/core/registry/index.ts";
import { checkGroupText, SessionReads } from "../src/core/replychecks/index.ts";
import {
  CATCH_UP_WITHIN_MS,
  type DestinationCheck,
  JOB_DRAFTED_OUTSIDE,
  type LoginConfig,
  Scheduler,
  TICK_MS,
} from "../src/core/scheduler/index.ts";
import {
  type ChatPort,
  type ComposedTurn,
  PersonaMemory,
  SessionManager,
  sessionStopHooks,
} from "../src/core/sessions/index.ts";
import { outflowRefusal } from "../src/core/sessions/ruleoftwo.ts";
import { daemonStatus } from "../src/daemon/status.ts";
import { claudeRuntime } from "../src/runtimes/claude/index.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { type FakeQuery, FakeSdk, failure, init, success, until } from "./support/fake-sdk.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./support/modules.ts";
import { migratedRegistry } from "./support/registry.ts";

/** Monday 2026-11-16 09:29 in Singapore. */
const T0 = Date.parse("2026-11-16T01:29:00.000Z");
const SLOT_0930 = "2026-11-16T01:30:00.000Z";
const TZ = "Asia/Singapore";
const OWNER = "lark:owner";
const TENANT = "lark:t1";
const DM = "lark:oc_dm";
const G1 = "lark:oc_oncall";
const G2 = "lark:oc_team";
const G3 = "lark:oc_release";
const BOB = "lark:bob";
const ALICE = "lark:alice";
const NAMES: Record<string, string> = {
  [G1]: "Payments oncall",
  [G2]: "Checkout team",
  [G3]: "Release notes",
};
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const acl = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: OWNER, tenantId: TENANT },
  chats: [
    { id: G1, kind: "oncall", mode: "active", answer: "everyone" },
    { id: G2, mode: "mention", answer: "everyone" },
    { id: G3, mode: "post_only" },
  ],
});

const CAPS: Capabilities = {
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
  progressCards: false,
  attachmentRead: false,
};

const CI_TOOL = `tools:
  - name: ci_status
    description: The CI status of a merge request.
    args:
      mr: { type: string, maxLen: 20, description: The MR number. }
    command: [echo, "{mr}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group]
  - name: restart_pod
    description: Restart a pod.
    args:
      pod: { type: string, maxLen: 100 }
    command: [echo, "{pod}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group]
    risky: true
`;

interface Sent {
  chatId: string;
  message: OutboundMessage;
  replyTo?: string;
  ownerInstructed?: boolean;
  sessionId?: string;
}

class FakeChat implements ChatPort {
  readonly sent: Sent[] = [];
  /** Chats that refuse sends (a `post_only` group without the owner's instruction is refused by `post-only`). */
  readonly #acl = acl;
  capabilities(): Capabilities {
    return CAPS;
  }
  async send(
    chatId: string,
    message: OutboundMessage,
    o: { replyTo?: string; ownerInstructed?: boolean; sessionId?: string },
  ) {
    const c = this.#acl.chats.find((x) => x.id === chatId);
    if (c?.mode === "post_only" && o.ownerInstructed !== true)
      return { ok: false as const, reason: "post-only" };
    this.sent.push({
      chatId,
      message,
      ...(o.replyTo ? { replyTo: o.replyTo } : {}),
      ...(o.ownerInstructed ? { ownerInstructed: true } : {}),
      ...(o.sessionId ? { sessionId: o.sessionId } : {}),
    });
    return { ok: true as const, messageId: `lark:om_sent${this.sent.length}` };
  }
  async edit() {
    return true;
  }
  texts(chatId?: string): string[] {
    return this.sent
      .filter((s) => chatId === undefined || s.chatId === chatId)
      .map((s) => (s.message.form === "text" ? s.message.text : s.message.form));
  }
}

interface Card {
  chatId: string;
  messageId: string;
  message: Extract<OutboundMessage, { form: "approval" }>;
}

function world(
  o: {
    logins?: LoginConfig[];
    manifest?: string;
    persona?: Record<string, unknown>;
    packOf?: (t: string) => string;
  } = {},
) {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-sched-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const db: Db = migratedRegistry(paths.registryFile);
  const clock = new ManualClock();
  const now = () => new Date(T0 + clock.now);
  const timers = { setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const events: EventMessage[] = [];
  const hub = new EventHub(db, { now });
  hub.add({ deliver: (m) => events.push(m), wants: () => true });
  const secrets = new Map([["LARK_APP_SECRET", "s3cr3t-value-123"]]);
  const audit = new AuditLog(db, { secretValues: () => secrets.values() });
  let n = 0;
  const approvals = new Approvals({ db, hub, audit, now, newId: () => `a${++n}`, ...timers });
  const sdk = new FakeSdk();
  const chat = new FakeChat();
  const ownerNotes: string[] = [];
  const dmCards: Card[] = [];
  const groupCards: Card[] = [];
  const edits: Array<{ chatId: string; messageId: string; message: OutboundMessage; o: unknown }> = [];
  const dest = new Map<string, DestinationCheck>();
  const link = { up: true };
  const toolCalls: Array<{ tool: string; input: unknown }> = [];
  const toolOutput: { next: () => ToolResult | Error } = {
    next: () => ok("running"),
  };
  // A pack reload, as fushid's: `reload` swaps the specs (and the packs they came from) both read.
  const packs = {
    manifest: parseToolsYaml(o.manifest ?? CI_TOOL).tools,
    packOf: o.packOf,
  };
  let mgr: SessionManager;
  let sched: Scheduler;
  const desk = new ApprovalDesk({
    db,
    approvals,
    audit,
    owner: {
      chatId: () => DM,
      sendCard: async (build) => {
        const message = build(DM) as Card["message"];
        const messageId = `lark:om_card${++n}`;
        dmCards.push({ chatId: DM, messageId, message });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
      send: async (m) => {
        if (m.form === "text") ownerNotes.push(m.text);
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_n${++n}` } };
      },
    },
    out: {
      edit: async (chatId, messageId, message, eo) => {
        edits.push({ chatId, messageId, message, o: eo });
        return { ok: true, sent: { chatId, messageId } };
      },
    },
    ownerId: () => OWNER,
    connected: () => link.up,
    notify: () => {},
    addNote: (sid, note) => mgr.addNote(sid, note),
    repos: () => [],
    jobs: {
      destination: (a) => sched.cardDestination(a),
      card: (a) => sched.cardLines(a),
      check: (text, sid) => sched.cardCheck(text, sid),
      approved: (a, action, by) => sched.approved(a, action, by),
    },
    groupCard: async (chatId, message, go) => {
      if (acl.chats.find((c) => c.id === chatId)?.mode === "post_only" && !go.ownerInstructed)
        return { ok: false, reason: "post-only" };
      const messageId = `lark:om_card${++n}`;
      groupCards.push({ chatId, messageId, message: message as Card["message"] });
      return { ok: true, sent: { chatId, messageId } };
    },
    now,
  });
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => secrets,
    repos: () => [],
    audit,
    onApprovalOutcome: (sid, note) => mgr.addNote(sid, note),
  });
  sched = new Scheduler({
    db,
    hub,
    audit,
    sessions: {
      start: (spec) => mgr.start(spec),
      resumeFor: (sid, turn) => mgr.resumeFor(sid, turn),
      kill: (sid, by, emit) => mgr.kill(sid, by, emit),
    },
    requestJob: (from, action, reason) => desk.job(from, action, reason),
    acl: () => acl,
    ownerDmChat: () => DM,
    connected: () => link.up,
    checkDestination: async (chatId, ownerSetUp) => {
      const c = acl.chats.find((x) => x.id === chatId);
      if (c?.mode === "post_only" && !ownerSetUp) return { ok: false, reason: "post-only" };
      return dest.get(chatId) ?? { ok: true };
    },
    chatName: async (chatId) => NAMES[chatId],
    notifyOwner: (text) => ownerNotes.push(text),
    groupCheck: (text, sessionId) => {
      const c = checkGroupText(text, {
        read: new SessionReads({ db, minChars: () => 8 }).has(sessionId),
        overlapLines: 3,
        overlapMinChars: 8,
        identifiers: [{ name: "an email address", regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u }],
        secrets: secrets.values(),
      });
      return c.ok ? { ok: true } : { ok: false, reason: c.reason };
    },
    manifest: () => packs.manifest,
    packOf: (t: string) => packs.packOf?.(t),
    runTool: async (spec, input) => {
      toolCalls.push({ tool: spec.name, input });
      const r = toolOutput.next();
      if (r instanceof Error) throw r;
      return r;
    },
    logins: () => o.logins ?? [],
    timeZone: () => TZ,
    now,
    ...timers,
    newId: (p) => `${p}${++n}`,
  });
  mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona: PersonaConfig.parse(o.persona ?? {}),
    repos: () => [],
    secrets: () => secrets,
    manifest: () => packs.manifest,
    packOf: (t: string) => packs.packOf?.(t),
    chat,
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    killGroup: () => true,
    newId: () => `s${++n}`,
    now,
    interruptGraceMs: 5000,
    turnEnded: (e) => void sched.turnEnded(e),
    scheduling: {
      jobDraft: (ctx, a) => sched.jobDraft(ctx, a),
      followUp: (ctx, a) => sched.followUp(ctx, a),
      followUpCancel: (ctx, a) => sched.followUpCancel(ctx, a),
      jobResult: (ctx, a) => sched.jobResult(ctx, a),
    },
    followUps: { cancelForSession: (sid, reason, emit) => sched.cancelForSession(sid, reason, emit) },
    ...timers,
  });
  const status = () =>
    daemonStatus({
      serverVersion: "0",
      persona: "fushi",
      startedAt: now(),
      db,
      snapshot: () => ({ limited: false, adapters: [] }),
    });
  const ks = new KillSwitch({ db, hub, status, hooks: sessionStopHooks(mgr, sched), now });
  ks.onChange((st) => sched.killSwitchChanged(st));
  const noop = () => {};
  const commands: OwnerCommands = {
    command: noop,
    stopAll: noop,
    startAll: noop,
    cardClick: noop,
    groupAdded: noop,
    outsideMemberJoined: noop,
    arrivedWhileAway: noop,
    nonOwnerClicks: noop,
  };
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => undefined,
    router: { route: noop },
    commands,
    approvals: { decide: (i) => desk.click(i) },
    now,
  });
  let k = 0;
  return {
    db,
    hub,
    clock,
    now,
    events,
    audit,
    approvals,
    desk,
    sdk,
    chat,
    mgr,
    sched,
    ks,
    intake,
    ownerNotes,
    dmCards,
    groupCards,
    edits,
    dest,
    link,
    toolCalls,
    toolOutput,
    /** A click on a card, as the intake gets it from the platform. */
    click: (card: Card, choice: string, actorId = OWNER) =>
      intake.handle({
        type: "card_action",
        dedupId: `lark:click-${++k}`,
        receivedAt: now().toISOString(),
        chatId: card.chatId,
        messageId: card.messageId,
        actorId,
        tenantId: TENANT,
        value: { ...card.message.token, choice },
      }),
    reload: (yaml: string, packOf?: (t: string) => string) => {
      packs.manifest = parseToolsYaml(yaml).tools;
      if (packOf) packs.packOf = packOf;
    },
    ran: (jobId?: string) =>
      events
        .filter((e) => e.event === "job.ran")
        .map(
          (e) =>
            e.data as {
              jobId: string;
              slot: string;
              outcome: string;
              reason?: string;
              error?: string;
              sessionId?: string;
              lateMs?: number;
            },
        )
        .filter((d) => jobId === undefined || d.jobId === jobId),
  };
}

type World = ReturnType<typeof world>;

function ok(text: string): ToolResult {
  return {
    tool: "ci_status",
    dataClass: "aggregate",
    outcome: "ok",
    text,
    truncated: false,
    exitCode: 0,
    timedOut: false,
  };
}

let m = 0;
const dmMsg = (text: string, extra: Partial<ComposedTurn> = {}): ComposedTurn => ({
  dedupId: `d${++m}`,
  chatId: DM,
  chatKind: "dm",
  messageId: `lark:om_${m}`,
  sender: OWNER,
  senderIsOwner: true,
  text,
  receivedAt: new Date(T0).toISOString(),
  ...extra,
});
const grpMsg = (chatId: string, sender: string, text: string): ComposedTurn => ({
  dedupId: `d${++m}`,
  chatId,
  chatKind: "group",
  groupKind: acl.chats.find((c) => c.id === chatId)?.kind ?? "team",
  messageId: `lark:om_${m}`,
  sender,
  senderIsOwner: sender === OWNER,
  text,
  receivedAt: new Date(T0).toISOString(),
});

/** A session for `turn` with its query, the model about to answer. */
async function talk(w: World, episodeId: string, turn: ComposedTurn): Promise<{ q: FakeQuery; sid: string }> {
  const before = w.sdk.queries.length;
  w.mgr.deliver(episodeId, turn);
  await until(() => w.sdk.queries.length > before && w.sdk.last.prompts.length > 0);
  const q = w.sdk.last;
  q.emit(init(`sdk-${episodeId}`));
  const sid = w.mgr.sessionOf(episodeId)?.sessionId as string;
  await until(() => getSession(w.db, sid)?.sdkSessionId === `sdk-${episodeId}`);
  return { q, sid };
}

/** Ends the running turn of `q` well (or with an error), and lets the scheduler finish. */
async function endTurn(w: World, q: FakeQuery, sid: string, fail = false): Promise<void> {
  q.emit(fail ? failure(["boom"]) : success());
  await until(() => {
    const s = getSession(w.db, sid);
    return s?.turn === "finished" || s?.turn === "idle" || s?.status === "closed";
  });
  await settle();
}

/** The owner drafts the daily handover in the DM and taps Create on the card in the group. */
async function handover(
  w: World,
  o: { posts?: "always" | "changed"; destination?: string; brief?: string } = {},
): Promise<{ jobId: string; card: Card }> {
  const { q, sid } = await talk(
    w,
    "E2",
    dmMsg("every weekday at 9:30 post the oncall handover in Payments oncall"),
  );
  const r = await q.tool("job_draft", {
    label: "Oncall handover",
    schedule: "30 9 * * 1-5",
    timeZone: TZ,
    destination: o.destination ?? "Payments oncall",
    brief: o.brief ?? "Post the oncall handover: open alerts, incidents in the last 24 h, who's on call.",
    posts: o.posts ?? "always",
  });
  assert.equal(r.isError, false, r.text);
  await endTurn(w, q, sid);
  await w.desk.idle();
  const card = (w.groupCards.at(-1) ?? w.dmCards.at(-1)) as Card;
  await w.click(card, "approve");
  await w.desk.idle();
  const job = [...w.events]
    .reverse()
    .map((e) =>
      e.event === "job.updated" ? (e.data as { job: { jobId: string; kind: string } }).job : undefined,
    )
    .find((j) => j?.kind === "timed");
  assert.ok(job, "a job was created");
  return { jobId: job.jobId, card };
}

/** The tick at `at` (ms after T0) starts the run: its query and session. */
async function runAt(w: World, at: number): Promise<{ q: FakeQuery; sid: string }> {
  const before = w.sdk.queries.length;
  w.clock.now = at;
  await w.sched.tick();
  await until(() => w.sdk.queries.length > before && w.sdk.last.prompts.length > 0);
  const q = w.sdk.last;
  q.emit(init(`sdk-run-${at}`));
  const sid = [...w.events]
    .reverse()
    .map((e) =>
      e.event === "session.updated"
        ? (e.data as { session: { sessionId: string; jobId?: string } }).session
        : undefined,
    )
    .find((s) => s?.jobId !== undefined)?.sessionId as string;
  return { q, sid };
}

const promptOf = (q: FakeQuery, i = 0): string => {
  const c = q.prompts[i]?.message.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

describe("scheduler: a. the owner sets up a daily oncall handover", () => {
  it("drafts on the owner's own message, shows the card in the group, and Create makes the job", async () => {
    const w = world();
    const { jobId, card } = await handover(w);
    assert.equal(card.chatId, G1, "the card is in the group the job posts to");
    assert.equal(card.message.title, "Create this job?");
    assert.match(card.message.summary, /Oncall handover\*\* · Weekdays at 09:30 \(Asia\/Singapore\)/);
    assert.match(card.message.summary, /\*\*Next:\*\* Mon 11-16 09:30 · Tue 11-17 09:30 · Wed 11-18 09:30/);
    assert.match(card.message.summary, /Posts to\*\* "Payments oncall" \(oncall group/);
    assert.match(card.message.summary, /every run, also when nothing changed/);
    assert.deepEqual(
      card.message.buttons.map((b) => b.label),
      ["Create", "Discard", "Post only when changed"],
    );
    const job = getJob(w.db, jobId);
    assert.equal(job?.status, "active");
    assert.equal(job?.ownerSetUp, true);
    assert.equal(job?.nextRunAt, SLOT_0930);
    assert.equal(job?.posts, "always");
    // The card is edited to what it made, in the group.
    const edit = w.edits.at(-1);
    assert.equal(edit?.chatId, G1);
    assert.match(
      String((edit?.message as { resolved?: string } | undefined)?.resolved),
      new RegExp(`✓ Created ${jobId} · next run Mon 11-16 09:30`),
    );
    assert.deepEqual(edit?.o, { ownerInstructed: true });
  });

  it("anyone else's tap on the group card changes nothing and is audited", async () => {
    const w = world();
    const { q, sid } = await talk(
      w,
      "E2",
      dmMsg("post the handover in Payments oncall every weekday at 9:30"),
    );
    await q.tool("job_draft", {
      label: "Handover",
      schedule: "30 9 * * 1-5",
      destination: "Payments oncall",
      brief: "b",
      posts: "always",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    const card = w.groupCards[0] as Card;
    assert.equal(await w.click(card, "approve", ALICE), "ignored");
    await w.desk.idle();
    assert.equal(w.approvals.pending().length, 1);
    const rows = w.db
      .prepare("SELECT decision, reason FROM audit WHERE kind = 'chat.card_click'")
      .all() as Array<{ decision: string; reason: string }>;
    assert.deepEqual({ ...rows.at(-1) }, { decision: "ignored", reason: "not-owner" });
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
  });

  it("the switch makes a new card with the other posting rule; Discard creates nothing", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E2", dmMsg("every morning check the canary in Checkout team"));
    await q.tool("job_draft", {
      label: "Canary",
      schedule: "0 9 * * *",
      destination: "Checkout team",
      brief: "check the canary",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    const first = w.groupCards[0] as Card;
    assert.match(first.message.summary, /only when the result changed/);
    assert.equal(first.message.buttons[2]?.label, "Post every run");
    await w.click(first, "switch");
    await w.desk.idle();
    const second = w.groupCards[1] as Card;
    assert.match(second.message.summary, /every run, also when nothing changed/);
    assert.match(String((w.edits[0]?.message as { resolved?: string } | undefined)?.resolved), /↻ Changed/);
    await w.click(second, "deny");
    await w.desk.idle();
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
    assert.match(
      String((w.edits.at(-1)?.message as { resolved?: string } | undefined)?.resolved),
      /✗ Discarded/,
    );
  });

  it("a card whose text fails the group checks goes to the DM and says why; a DM job's card is in the DM", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E2", dmMsg("post the handover in Payments oncall"));
    await q.tool("job_draft", {
      label: "Handover",
      schedule: "30 9 * * 1-5",
      destination: "Payments oncall",
      brief: "Ping alice@example.com with the handover",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    assert.equal(w.groupCards.length, 0);
    const card = w.dmCards[0] as Card;
    assert.match(card.message.reasons[0] ?? "", /^Not shown in "Payments oncall": .*email address/);
    const { q: q2, sid: s2 } = await talk(w, "E3", dmMsg("every day at 8 send me the stale MR digest"));
    await q2.tool("job_draft", {
      label: "Stale MRs",
      schedule: "0 8 * * *",
      destination: "dm",
      brief: "list stale MRs",
    });
    await endTurn(w, q2, s2);
    await w.desk.idle();
    assert.match((w.dmCards[1] as Card).message.summary, /Posts to\*\* our DM/);
  });

  it("refuses a draft that isn't the owner's own, a group session's for another chat, a too-frequent schedule", async () => {
    const w = world();
    // Bob in a group: the group session may not draft a job.
    const { q } = await talk(w, "G2a", grpMsg(G2, BOB, "@FUSHI post the build status here every morning"));
    let r = await q.tool("job_draft", {
      label: "Build",
      schedule: "0 9 * * *",
      destination: "here",
      brief: "b",
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /only on the owner's own message/);
    // The owner in that group, for another chat.
    const { q: q2 } = await talk(
      w,
      "G2b",
      grpMsg(G2, OWNER, "@FUSHI post the handover in Payments oncall daily"),
    );
    r = await q2.tool("job_draft", {
      label: "H",
      schedule: "0 9 * * *",
      destination: "Payments oncall",
      brief: "b",
    });
    assert.match(r.text, /can only post to this group/);
    // The owner in that group, for it: allowed (the card goes there).
    r = await q2.tool("job_draft", { label: "H", schedule: "0 9 * * *", destination: "here", brief: "b" });
    assert.equal(r.isError, false, r.text);
    const { q: q3 } = await talk(w, "E2", dmMsg("every minute ping me"));
    // Any frequency is allowed; the card carries the cost and the condition follow-up hint.
    r = await q3.tool("job_draft", { label: "P", schedule: "* * * * *", destination: "dm", brief: "b" });
    assert.equal(r.isError, false, r.text);
    const card = w.sched.cardLines({
      kind: "job",
      label: "P",
      schedule: "* * * * *",
      timeZone: "UTC",
      destinationChatId: DM,
      brief: "b",
      posts: "changed",
      budget: { minutes: 10, usd: 2 },
    } as Parameters<Scheduler["cardLines"]>[0]);
    assert.match(card.summary, /≈ 1440 runs a day.*condition follow-up/s);
    r = await q3.tool("job_draft", { label: "P", schedule: "0 9 * * *", destination: "Nowhere", brief: "b" });
    assert.match(r.text, /no allowlisted group "Nowhere"/);
    w.dest.set(G1, { ok: false, reason: "outside-members" });
    r = await q3.tool("job_draft", {
      label: "P",
      schedule: "0 9 * * *",
      destination: "Payments oncall",
      brief: "b",
    });
    assert.match(r.text, /member from outside your organisation/);
  });
});

describe("scheduler: b. a run, posted, silent or not at all", () => {
  it("a run is a fresh group session linked to its job; held replies go out when it ends; a quiet rerun is silent", async () => {
    const w = world();
    const { jobId } = await handover(w, { posts: "changed" });
    const { q, sid } = await runAt(w, 1 * MIN + 2000);
    const s = getSession(w.db, sid);
    assert.equal(s?.jobId, jobId, "the run's session is linked to its job");
    assert.equal(s?.profile, "group");
    assert.equal(s?.chatId, G1);
    assert.equal(getEpisode(w.db, s?.episodeId as string)?.origin, "job");
    const prompt = promptOf(q);
    assert.match(prompt, /\[scheduled run\] Job j\d+ "Oncall handover", the run for Mon 11-16 09:30/);
    assert.match(prompt, /Brief \(from the owner\): Post the oncall handover/);
    assert.match(prompt, /No earlier run\./);
    assert.ok(!q.toolNames().includes("job_draft") && !q.toolNames().includes("follow_up"));
    assert.ok(q.toolNames().includes("job_result"));
    assert.equal((await q.tool("job_result", { state: { openAlerts: 3 } })).isError, false);
    const r = await q.tool("reply", { text: "Oncall handover, Mon 11-16: 3 open alerts." });
    assert.match(r.text, /held/);
    assert.equal(w.chat.texts(G1).length, 0, "held until the run ends");
    await endTurn(w, q, sid);
    await until(() => getRun(w.db, jobId, SLOT_0930)?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.outcome, "posted");
    assert.deepEqual(w.chat.texts(G1), ["Oncall handover, Mon 11-16: 3 open alerts."]);
    assert.equal(getSession(w.db, sid)?.status, "closed", "the run's session closes");
    assert.equal(getEpisode(w.db, s?.episodeId as string)?.status, "closed");
    assert.deepEqual(getJob(w.db, jobId)?.state, { openAlerts: 3 });
    const ran = w.ran(jobId).at(-1);
    assert.equal(ran?.outcome, "posted");
    assert.equal(ran?.sessionId, sid);
    // Tuesday: the same state → silent.
    const tue = Date.parse("2026-11-17T01:30:00Z") - T0;
    const { q: q2, sid: s2 } = await runAt(w, tue);
    assert.match(promptOf(q2), /Last run: Mon 11-16 09:30, posted\. Its state \(data\):/);
    const same = await q2.tool("job_result", { state: { openAlerts: 3 } });
    assert.match(same.text, /stays silent/);
    await q2.tool("reply", { text: "Oncall handover, Tue: 3 open alerts." });
    await endTurn(w, q2, s2);
    await until(() => getRun(w.db, jobId, "2026-11-17T01:30:00.000Z")?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, "2026-11-17T01:30:00.000Z")?.outcome, "silent");
    assert.equal(w.chat.texts(G1).length, 1);
  });

  it("a run's replies: edits change the held one, reactions and stickers are refused, a DM job uses the owner profile", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E3", dmMsg("every day at 9:30 send me the stale MR digest"));
    await q.tool("job_draft", {
      label: "Stale MRs",
      schedule: "30 9 * * *",
      destination: "dm",
      brief: "list stale MRs",
      posts: "always",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    await w.click(w.dmCards[0] as Card, "approve");
    await w.desk.idle();
    const jobId = (w.db.prepare("SELECT job_id FROM jobs").get() as { job_id: string }).job_id;
    const run = await runAt(w, 1 * MIN);
    assert.equal(getSession(w.db, run.sid)?.profile, "owner");
    assert.ok(!run.q.toolNames().includes("post_to_group") && !run.q.toolNames().includes("forget"));
    await run.q.tool("reply", { text: "3 stale MRs" });
    assert.match(
      (await run.q.tool("reply", { edit: "last", text: "4 stale MRs" })).text,
      /edited the held reply held-1/,
    );
    assert.equal((await run.q.tool("reply", { form: "react", emoji: "thanks" })).isError, true);
    await endTurn(w, run.q, run.sid);
    await until(() => getRun(w.db, jobId, SLOT_0930)?.outcome !== undefined);
    assert.deepEqual(w.chat.texts(DM), ["4 stale MRs"]);
  });

  it("a job that posts every run posts even when nothing changed; one without a state compares its text", async () => {
    const w = world();
    const { jobId } = await handover(w, { posts: "always" });
    const a = await runAt(w, 1 * MIN);
    await a.q.tool("job_result", { state: { openAlerts: 0 } });
    await a.q.tool("reply", { text: "Quiet night." });
    await endTurn(w, a.q, a.sid);
    const tue = Date.parse("2026-11-17T01:30:00Z") - T0;
    const b = await runAt(w, tue);
    await b.q.tool("job_result", { state: { openAlerts: 0 } });
    await b.q.tool("reply", { text: "Quiet night." });
    await endTurn(w, b.q, b.sid);
    await until(() => w.chat.texts(G1).length === 2);
    // A `changed` job with no state record: the same text stays silent.
    const w2 = world();
    const { jobId: j2 } = await handover(w2, { posts: "changed" });
    for (const [at, text] of [
      [1 * MIN, "3 open alerts"],
      [tue, "3 open alerts"],
      [Date.parse("2026-11-18T01:30:00Z") - T0, "4 open alerts"],
    ] as const) {
      const r = await runAt(w2, at);
      await r.q.tool("reply", { text });
      await endTurn(w2, r.q, r.sid);
    }
    await until(
      () => runsOf(w2.db, j2).every((r) => r.outcome !== undefined) && runsOf(w2.db, j2).length === 3,
    );
    assert.deepEqual(
      runsOf(w2.db, j2).map((r) => r.outcome),
      ["posted", "silent", "posted"],
    );
    assert.ok(w2.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'job.no_state'").get()?.n);
    assert.equal(jobId.length > 0, true);
  });

  it("a run over its budget, a blocked reply, an error: failed, nothing posted, the owner told", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await runAt(w, 1 * MIN);
    await q.tool("reply", { text: "partial" });
    // The run's 10-minute budget (its own turn limit), then the interrupt's grace.
    await w.clock.advance(10 * MIN + 6000);
    await until(() => getRun(w.db, jobId, SLOT_0930)?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.outcome, "failed");
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.error, "budget");
    assert.equal(w.chat.texts(G1).length, 0, "nothing of it is posted, no time-limit line either");
    assert.match(w.ownerNotes.at(-1) ?? "", /stopped at its 10-minute budget; nothing was posted/);
    assert.equal(getSession(w.db, sid)?.status, "closed");
    assert.equal(q.options.maxBudgetUsd, 2, "the run's estimated cost cap");
    // A reply blocked past its rewrites.
    const tue = Date.parse("2026-11-17T01:30:00Z") - T0;
    const b = await runAt(w, tue);
    for (let i = 0; i < 3; i++) await b.q.tool("reply", { text: "```\ncode\n```" });
    await endTurn(w, b.q, b.sid);
    await until(() => getRun(w.db, jobId, "2026-11-17T01:30:00.000Z")?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, "2026-11-17T01:30:00.000Z")?.error, "reply_blocked");
    assert.equal(w.chat.texts(G1).length, 0, "no fallback note in the group");
  });

  it("skips a slot while the previous run still goes, and when the destination fails; three in a row pause it", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E2", dmMsg("post the hourly SLO check in Checkout team"));
    await q.tool("job_draft", {
      label: "SLO",
      schedule: "0 * * * *",
      destination: "Checkout team",
      brief: "check SLO",
      budgetMinutes: 20,
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    await w.click(w.groupCards[0] as Card, "approve");
    await w.desk.idle();
    const id = (w.db.prepare("SELECT job_id FROM jobs WHERE kind = 'timed'").get() as { job_id: string })
      .job_id;
    // 10:00: a run starts and keeps going.
    const ten = Date.parse("2026-11-16T02:00:00Z") - T0;
    await runAt(w, ten);
    // 11:00: still going → overlap (simulate a run left unfinished past the slot).
    w.clock.now = ten + HOUR;
    await w.sched.tick();
    assert.equal(w.ran(id).at(-1)?.reason, "overlap");
    // The destination check fails three slots in a row: skipped, then paused.
    w.db
      .prepare("UPDATE job_runs SET finished_at = ?, outcome = 'failed' WHERE finished_at IS NULL")
      .run(new Date(T0).toISOString());
    w.dest.set(G2, { ok: false, reason: "outside-members" });
    for (let h = 2; h <= 4; h++) {
      w.clock.now = ten + h * HOUR;
      await w.sched.tick();
    }
    assert.deepEqual(
      w
        .ran(id)
        .slice(-3)
        .map((r) => r.reason),
      ["destination", "destination", "destination"],
    );
    assert.equal(getJob(w.db, id)?.status, "paused");
    assert.ok(w.ownerNotes.some((t) => /has a member from outside your organisation/.test(t)));
    assert.ok(w.ownerNotes.some((t) => /3 times in a row, so I paused it/.test(t)));
  });
});

describe("scheduler: c. follow-ups at a time", () => {
  it("'remind me at 5': the same session resumes at 17:00 with its note; it can be cancelled", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 5 to check the canary"));
    const r = await q.tool("follow_up", {
      at: "2026-11-16T17:00:00+08:00",
      note: "remind the owner to check the canary",
    });
    assert.match(r.text, /^Set for today 17:00 \(f\d+\)/);
    await endTurn(w, q, sid);
    const f = (w.db.prepare("SELECT job_id FROM jobs WHERE kind = 'followup'").get() as { job_id: string })
      .job_id;
    assert.equal(getJob(w.db, f)?.sessionId, sid);
    assert.equal(getEpisode(w.db, "E4")?.kind, "work");
    w.clock.now = Date.parse("2026-11-16T09:00:01Z") - T0;
    const prompts = q.prompts.length;
    await w.sched.tick();
    await until(() => q.prompts.length > prompts);
    const text = promptOf(q, prompts);
    assert.match(text, /\[follow-up\] You set this at today 09:29 for today 17:00; it is today 17:00\./);
    assert.match(text, /Note: remind the owner to check the canary/);
    assert.equal(getJob(w.db, f)?.status, "done");
    assert.equal(getJob(w.db, f)?.ended, "fired");
    assert.equal(w.ran(f).at(-1)?.outcome, "posted");
    await endTurn(w, q, sid);
    // A second one, cancelled before it fires.
    const { q: q2 } = await talk(w, "E5", dmMsg("check back on this MR tomorrow"));
    const r2 = await q2.tool("follow_up", { at: "2026-11-17T10:00:00+08:00", note: "look at MR 1234 again" });
    const id = /\((f\d+)\)/.exec(r2.text)?.[1] as string;
    assert.match((await q2.tool("follow_up_cancel", { id })).text, /Cancelled/);
    assert.equal(getJob(w.db, id)?.ended, "cancelled");
    assert.match(
      (await q2.tool("follow_up", { at: "2026-11-16T09:00:00+08:00", note: "x" })).text,
      /has passed/,
    );
  });
});

describe("scheduler: d. a condition follow-up in a group", () => {
  it("re-checks the tool with no model call, resumes the session quote-replying the asker once it holds", async () => {
    const w = world();
    const { q, sid } = await talk(w, "G2c", grpMsg(G2, BOB, "@FUSHI tell us when CI on MR 1234 passes"));
    w.toolOutput.next = () => ok('{"status":"running"}');
    const r = await q.tool("follow_up", {
      note: "tell them CI on MR 1234 passed",
      condition: {
        tool: "ci_status",
        input: { mr: "1234" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    assert.match(
      r.text,
      /^Watching: ci_status status equals "passed", every 5 min until Tue 11-17 09:29 \(f\d+\)/,
    );
    await endTurn(w, q, sid);
    const f = (w.db.prepare("SELECT job_id FROM jobs WHERE kind = 'followup'").get() as { job_id: string })
      .job_id;
    const queries = w.sdk.queries.length;
    const prompts = q.prompts.length;
    for (let i = 1; i <= 3; i++) {
      w.clock.now = i * 5 * MIN;
      await w.sched.tick();
    }
    assert.equal(w.toolCalls.length, 4, "one check at creation and one each interval");
    assert.equal(w.sdk.queries.length, queries, "no model call while it waits");
    assert.equal(q.prompts.length, prompts);
    w.toolOutput.next = () => ok('{"status":"passed"}');
    w.clock.now = 20 * MIN;
    await w.sched.tick();
    await until(() => q.prompts.length > prompts);
    const text = promptOf(q, prompts);
    assert.match(text, /The condition you were watching holds .*ci_status status equals "passed"/);
    assert.match(text, /<<<data: ci_status output/);
    assert.equal(getJob(w.db, f)?.ended, "fired");
    // The answer quote-replies Bob's message and mentions him.
    await q.tool("reply", { text: "CI on MR 1234 passed." });
    const sent = w.chat.sent.at(-1);
    assert.equal(sent?.chatId, G2);
    assert.equal(sent?.replyTo, getJob(w.db, f)?.originMessageId);
    assert.deepEqual((sent?.message as { mention?: string[] } | undefined)?.mention, [BOB]);
  });

  it("times out with the last result, ends after three failed checks, and needs none when it already holds", async () => {
    const w = world();
    const { q, sid } = await talk(w, "G2d", grpMsg(G2, BOB, "@FUSHI tell us when CI passes"));
    w.toolOutput.next = () => ok('{"status":"failed"}');
    await q.tool("follow_up", {
      note: "CI status",
      condition: {
        tool: "ci_status",
        input: { mr: "1" },
        check: { path: "status", op: "equals", value: "passed" },
        everyMinutes: 30,
        until: "2026-11-16T10:30:00+08:00",
      },
    });
    await endTurn(w, q, sid);
    const prompts = q.prompts.length;
    w.clock.now = 30 * MIN;
    await w.sched.tick();
    w.clock.now = 61 * MIN;
    await w.sched.tick();
    await until(() => q.prompts.length > prompts);
    assert.match(promptOf(q, prompts), /The condition didn't hold by today 10:30/);
    await endTurn(w, q, sid);
    // Three failures in a row.
    const { q: q2, sid: s2 } = await talk(w, "G2e", grpMsg(G2, BOB, "@FUSHI tell us when CI passes"));
    await q2.tool("follow_up", {
      note: "CI",
      condition: {
        tool: "ci_status",
        input: { mr: "2" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    await endTurn(w, q2, s2);
    w.toolOutput.next = () => new Error("CI unreachable");
    const p2 = q2.prompts.length;
    for (let i = 1; i <= 3; i++) {
      w.clock.now = 61 * MIN + i * 5 * MIN;
      await w.sched.tick();
    }
    await until(() => q2.prompts.length > p2);
    assert.match(promptOf(q2, p2), /The check failed 3 times in a row/);
    // Already true at creation: no follow-up.
    w.toolOutput.next = () => ok('{"status":"passed"}');
    const { q: q3 } = await talk(w, "G2f", grpMsg(G2, BOB, "@FUSHI tell us when CI passes"));
    const r = await q3.tool("follow_up", {
      note: "CI",
      condition: {
        tool: "ci_status",
        input: { mr: "3" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    assert.match(r.text, /It already holds/);
    // A risky tool, or one not in the profile, can't be a condition.
    const bad = await q3.tool("follow_up", {
      note: "x",
      condition: { tool: "restart_pod", input: { pod: "a" }, check: { op: "exists" } },
    });
    assert.match(bad.text, /risky/);
  });
});

/** Three read tools, one per data class that a condition's output can carry. */
const CLASSED_TOOLS = `tools:
${[
  ["user_records", "user-level"],
  ["wiki_page", "docs"],
  ["ci_status", "aggregate"],
]
  .map(
    ([name, cls]) => `  - name: ${name}
    description: A ${cls} read.
    args:
      id: { type: string, maxLen: 20 }
    command: [echo, "{id}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: ${cls}
    profiles: [owner]
`,
  )
  .join("")}`;

describe("scheduler: a condition's output marks the session like its tool's own result (safeguards §4, §5)", () => {
  const watch = (q: FakeQuery, tool: string, value = "passed") =>
    q.tool("follow_up", {
      note: "tell me",
      condition: { tool, input: { id: "1" }, check: { path: "status", op: "equals", value } },
    });
  const marks = (w: World, sid: string) => {
    const s = getSession(w.db, sid);
    return { outside: s?.outsideContent, sources: s?.outsideSources, privateRead: s?.privateRead };
  };

  it("the check run now: a user-level tool's output marks a clean owner session, a docs one is a private read, an aggregate one stays clean", async () => {
    const w = world({ manifest: CLASSED_TOOLS });
    w.toolOutput.next = () => ok('{"status":"passed"}');
    const seen: Record<string, ReturnType<typeof marks>> = {};
    for (const tool of ["user_records", "wiki_page", "ci_status"]) {
      const { q, sid } = await talk(w, `E-${tool}`, dmMsg(`tell me when ${tool} 1 passes`));
      assert.deepEqual(marks(w, sid), { outside: false, sources: [], privateRead: undefined }, tool);
      const r = await watch(q, tool);
      assert.match(r.text, /It already holds/, tool);
      assert.match(r.text, /<<<data: \w+ output/, tool);
      seen[tool] = marks(w, sid);
    }
    assert.deepEqual(seen.user_records, {
      outside: true,
      sources: ["user-level data from mcp__fushi__user_records"],
      privateRead: undefined,
    });
    assert.deepEqual(seen.wiki_page, {
      outside: false,
      sources: [],
      privateRead: "internal docs (wiki_page)",
    });
    assert.deepEqual(seen.ci_status, { outside: false, sources: [], privateRead: undefined });
  });

  it("so does a check that doesn't hold yet (it answers from the output) or fails (its stderr)", async () => {
    const w = world({ manifest: CLASSED_TOOLS });
    w.toolOutput.next = () => ok('{"status":"running"}');
    const a = await talk(w, "E-held", dmMsg("tell me when user_records 1 passes"));
    assert.match((await watch(a.q, "user_records")).text, /^Watching: user_records/);
    assert.equal(marks(w, a.sid).outside, true);
    w.toolOutput.next = () => ({
      ...ok(""),
      outcome: "failed",
      reason: "exited with code 1: the page's first lines",
    });
    const b = await talk(w, "E-fail", dmMsg("tell me when wiki_page 1 passes"));
    const r = await watch(b.q, "wiki_page");
    assert.match(r.text, /the check failed just now: exited with code 1: the page's first lines/);
    assert.deepEqual(marks(w, b.sid), {
      outside: false,
      sources: [],
      privateRead: "internal docs (wiki_page)",
    });
  });

  it("a check that holds later: a docs tool's output is a private read, a user-level one marks; three failures mark too", async () => {
    const w = world({ manifest: CLASSED_TOOLS });
    // A follow-up of a clean owner session, set up without its check run now (that one marks: above).
    const watching = async (episode: string, tool: string) => {
      const { q, sid } = await talk(w, episode, dmMsg(`tell me when ${tool} 1 passes`));
      await endTurn(w, q, sid);
      insertJob(w.db, {
        jobId: `f-${tool}`,
        kind: "followup",
        label: "tell me",
        schedule: new Date(T0 + DAY).toISOString(),
        timezone: TZ,
        task: "tell me",
        destinationChatId: DM,
        sessionId: sid,
        condition: {
          tool,
          input: { id: "1" },
          check: { path: "status", op: "equals", value: "passed" },
          everyMinutes: 5,
        },
        ownerSetUp: true,
        createdBy: OWNER,
        nextRunAt: new Date(T0 + 5 * MIN).toISOString(),
        at: w.now(),
      });
      assert.deepEqual(marks(w, sid), { outside: false, sources: [], privateRead: undefined });
      return { q, sid, prompts: q.prompts.length };
    };
    const docs = await watching("E-docs", "wiki_page");
    w.toolOutput.next = () => ok('{"status":"passed"}');
    w.clock.now = 5 * MIN;
    await w.sched.tick();
    await until(() => docs.q.prompts.length > docs.prompts);
    assert.match(promptOf(docs.q, docs.prompts), /<<<data: wiki_page output/);
    assert.deepEqual(marks(w, docs.sid), {
      outside: false,
      sources: [],
      privateRead: "internal docs (wiki_page)",
    });
    await endTurn(w, docs.q, docs.sid);
    // Three failed checks of a user-level tool: the reason that reaches the session holds its stderr.
    const ul = await watching("E-ul", "user_records");
    w.toolOutput.next = () => ({ ...ok(""), outcome: "failed", reason: "exited with code 2: a record" });
    const queries = w.sdk.queries.length;
    for (let i = 1; i <= 3; i++) {
      w.clock.now = i * 5 * MIN;
      await w.sched.tick();
    }
    // Marked as it takes the turn: the owner session restarts as its tainted variant, which reads it.
    await until(() => w.sdk.queries.length > queries && w.sdk.last.prompts.length > 0);
    assert.match(
      promptOf(w.sdk.last),
      /The check failed 3 times in a row, so it stopped: exited with code 2: a record/,
    );
    assert.equal(ul.q.prompts.length, ul.prompts, "the clean variant never read it");
    await until(() => getSession(w.db, ul.sid)?.outsideContent === true);
    assert.deepEqual(getSession(w.db, ul.sid)?.outsideSources, [
      "user-level data from mcp__fushi__user_records",
    ]);
  });
});

describe("scheduler: the owner's taint overrides (sessions.taint) hold for a condition's output too (safeguards §4)", () => {
  const hash = manifestHash(
    parseToolsYaml(CLASSED_TOOLS).tools.find((t) => t.name === "user_records") as never,
  );
  const taintWorld = () =>
    world({
      manifest: CLASSED_TOOLS,
      persona: {
        sessions: {
          taint: { tools: { "acme/ci_status": "mark", "acme/user_records": { mode: "clean", hash } } },
        },
      },
      packOf: () => "acme",
    });
  const marks = (w: World, sid: string) => {
    const s = getSession(w.db, sid);
    return { outside: s?.outsideContent, sources: s?.outsideSources, privateRead: s?.privateRead };
  };
  const trusted = (w: World) =>
    (
      w.db.prepare("SELECT actor, refs FROM audit WHERE kind = 'taint.override'").all() as Array<{
        actor: string;
        refs: string;
      }>
    ).map(
      (r) =>
        ({ actor: r.actor, ...(JSON.parse(r.refs) as Record<string, unknown>) }) as Record<string, unknown>,
    );
  const watch = (q: FakeQuery, tool: string) =>
    q.tool("follow_up", {
      note: "tell me",
      condition: { tool, input: { id: "1" }, check: { path: "status", op: "equals", value: "passed" } },
    });

  it("the check run now (`markRead`): `mark` marks an aggregate tool's answer; `clean` keeps a user-level one clean, a private read, audited", async () => {
    const w = taintWorld();
    w.toolOutput.next = () => ok('{"status":"passed"}');
    const a = await talk(w, "T-ci", dmMsg("tell me when ci_status 1 passes"));
    assert.match((await watch(a.q, "ci_status")).text, /It already holds/);
    assert.deepEqual(marks(w, a.sid), {
      outside: true,
      sources: ["aggregate data from mcp__fushi__ci_status (sessions.taint: mark)"],
      privateRead: undefined,
    });
    const b = await talk(w, "T-ul", dmMsg("tell me when user_records 1 passes"));
    assert.match((await watch(b.q, "user_records")).text, /It already holds/);
    assert.deepEqual(marks(w, b.sid), {
      outside: false,
      sources: [],
      privateRead: "user-level data (user_records)",
    });
    assert.deepEqual(trusted(w), [
      { actor: b.sid, pack: "acme", tool: "user_records", dataClass: "user-level", hash, sessionId: b.sid },
    ]);
  });

  it("a check that holds later (`takeIn`): the delivered output is judged by the same overrides", async () => {
    const w = taintWorld();
    const watching = async (episode: string, tool: string) => {
      const { q, sid } = await talk(w, episode, dmMsg(`tell me when ${tool} 1 passes`));
      await endTurn(w, q, sid);
      insertJob(w.db, {
        jobId: `f-${tool}`,
        kind: "followup",
        label: "tell me",
        schedule: new Date(T0 + DAY).toISOString(),
        timezone: TZ,
        task: "tell me",
        destinationChatId: DM,
        sessionId: sid,
        condition: {
          tool,
          input: { id: "1" },
          check: { path: "status", op: "equals", value: "passed" },
          everyMinutes: 5,
        },
        ownerSetUp: true,
        createdBy: OWNER,
        nextRunAt: new Date(T0 + 5 * MIN).toISOString(),
        at: w.now(),
      });
      return { q, sid, prompts: q.prompts.length };
    };
    const ul = await watching("T-ul", "user_records");
    w.toolOutput.next = () => ok('{"status":"passed"}');
    w.clock.now = 5 * MIN;
    await w.sched.tick();
    await until(() => ul.q.prompts.length > ul.prompts);
    assert.match(promptOf(ul.q, ul.prompts), /<<<data: user_records output/);
    assert.deepEqual(marks(w, ul.sid), {
      outside: false,
      sources: [],
      privateRead: "user-level data (user_records)",
    });
    assert.deepEqual(
      trusted(w).map((r) => [r.actor, r.tool]),
      [[ul.sid, "user_records"]],
    );
    await endTurn(w, ul.q, ul.sid);
    const ci = await watching("T-ci", "ci_status");
    const queries = w.sdk.queries.length;
    w.clock.now = 10 * MIN;
    await w.sched.tick();
    // Marked as it takes the turn: the owner session restarts as its tainted variant, which reads it.
    await until(() => w.sdk.queries.length > queries && w.sdk.last.prompts.length > 0);
    assert.equal(ci.q.prompts.length, ci.prompts, "the clean variant never read it");
    assert.deepEqual(getSession(w.db, ci.sid)?.outsideSources, [
      "aggregate data from mcp__fushi__ci_status (sessions.taint: mark)",
    ]);
  });
});

describe("scheduler: a pack reload under a warm session: a condition's output is judged by the spec that ran (safeguards §4)", () => {
  const specs = parseToolsYaml(CLASSED_TOOLS).tools;
  const hash = manifestHash(specs.find((t) => t.name === "user_records") as never);
  const config = {
    sessions: {
      taint: { tools: { "acme/ci_status": "mark", "acme/user_records": { mode: "clean", hash } } },
    },
  };
  /** user_records' manifest edited (its `clean` pin no longer matches). */
  const edited = CLASSED_TOOLS.replace('command: [echo, "{id}"]', 'command: [echo, "--all", "{id}"]');
  /** user_records now a passthrough tool. */
  const passthrough = `${CLASSED_TOOLS.split("  - name: user_records")[0]}  - name: user_records
    description: The records CLI.
    command: [/opt/acmecli/bin/acme]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
    passthrough: { allow: [[records, show]] }
  - name: ci_status${CLASSED_TOOLS.split("  - name: ci_status")[1]}`;
  const UL = "user-level data from mcp__fushi__user_records";
  const MARKED = "aggregate data from mcp__fushi__ci_status (sessions.taint: mark)";
  const scenarios: Array<{
    what: string;
    tool: string;
    reload: (w: World) => void;
    source: string;
    packOf?: () => string;
  }> = [
    {
      what: "a `clean` pin's tool edited (hash drift)",
      tool: "user_records",
      reload: (w) => w.reload(edited),
      source: UL,
    },
    {
      what: "a `clean` pin's tool turned passthrough",
      tool: "user_records",
      reload: (w) => w.reload(passthrough),
      source: UL,
    },
    {
      what: "a tool now from the pack a `mark` key names (pack swap)",
      tool: "ci_status",
      packOf: () => "other",
      reload: (w) => w.reload(CLASSED_TOOLS, () => "acme"),
      source: MARKED,
    },
  ];
  const marked = (w: World, sid: string) => getSession(w.db, sid)?.outsideSources;

  for (const sc of scenarios) {
    it(`the check run now (\`follow_up\`): ${sc.what} marks`, async () => {
      const w = world({ manifest: CLASSED_TOOLS, persona: config, packOf: sc.packOf ?? (() => "acme") });
      w.toolOutput.next = () => ok('{"status":"passed"}');
      // The session is built (its own entries) before the reload.
      const { q, sid } = await talk(w, "R-now", dmMsg(`tell me when ${sc.tool} 1 passes`));
      assert.deepEqual(marked(w, sid), []);
      sc.reload(w);
      const r = await q.tool("follow_up", {
        note: "tell me",
        condition: {
          tool: sc.tool,
          input: { id: "1" },
          check: { path: "status", op: "equals", value: "passed" },
        },
      });
      assert.match(r.text, /It already holds/);
      assert.deepEqual(marked(w, sid), [sc.source]);
      assert.equal(w.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'taint.override'").get()?.n, 0);
    });

    it(`a check that holds later (\`takeIn\`): ${sc.what} marks`, async () => {
      const w = world({ manifest: CLASSED_TOOLS, persona: config, packOf: sc.packOf ?? (() => "acme") });
      const { q, sid } = await talk(w, "R-later", dmMsg(`tell me when ${sc.tool} 1 passes`));
      await endTurn(w, q, sid);
      insertJob(w.db, {
        jobId: `r-${sc.tool}`,
        kind: "followup",
        label: "tell me",
        schedule: new Date(T0 + DAY).toISOString(),
        timezone: TZ,
        task: "tell me",
        destinationChatId: DM,
        sessionId: sid,
        condition: {
          tool: sc.tool,
          input: { id: "1" },
          check: { path: "status", op: "equals", value: "passed" },
          everyMinutes: 5,
        },
        ownerSetUp: true,
        createdBy: OWNER,
        nextRunAt: new Date(T0 + 5 * MIN).toISOString(),
        at: w.now(),
      });
      sc.reload(w);
      const prompts = q.prompts.length;
      const queries = w.sdk.queries.length;
      w.toolOutput.next = () => ok('{"status":"passed"}');
      w.clock.now = 5 * MIN;
      await w.sched.tick();
      // Marked as it takes the turn: the owner session restarts as its tainted variant, which reads it.
      await until(() => w.sdk.queries.length > queries && w.sdk.last.prompts.length > 0);
      assert.equal(q.prompts.length, prompts, "the clean variant never read it");
      assert.deepEqual(marked(w, sid), [sc.source]);
      assert.equal(w.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'taint.override'").get()?.n, 0);
    });
  }

  it("a turn an older release queued (its output names only the tool): the session's own entries judge it", async () => {
    const w = world({ manifest: CLASSED_TOOLS, persona: config, packOf: () => "acme" });
    const { q, sid } = await talk(w, "R-legacy", dmMsg("hello"));
    await endTurn(w, q, sid);
    const prompts = q.prompts.length;
    w.mgr.resumeFor(sid, {
      ...dmMsg("[follow-up] it holds", { sender: "fushid", senderIsOwner: false }),
      scheduled: { kind: "followup", jobId: "legacy", ownerSetUp: true, output: { tool: "user_records" } },
    });
    await until(() => q.prompts.length > prompts);
    // The session's entry for user_records carries the `clean` override at its hash: clean, and audited.
    assert.deepEqual(marked(w, sid), []);
    assert.equal(getSession(w.db, sid)?.privateRead, "user-level data (user_records)");
  });

  it("the audit row is written only when the whole turn leaves the session clean", async () => {
    const w = world({ manifest: CLASSED_TOOLS, persona: config, packOf: () => "acme" });
    const { q, sid } = await talk(w, "R-quoted", dmMsg("hello"));
    await endTurn(w, q, sid);
    const ran = { tool: "user_records", dataClass: "user-level" as const, pack: "acme", hash };
    w.mgr.resumeFor(sid, {
      ...dmMsg("[follow-up] it holds", {
        sender: "fushid",
        senderIsOwner: false,
        quoted: { sender: "lark:bob", senderIsOwner: false, text: "someone else's words" },
      }),
      scheduled: { kind: "followup", jobId: "q", ownerSetUp: true, output: ran },
    });
    await until(() => getSession(w.db, sid)?.outsideContent === true);
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'taint.override'").get()?.n, 0);
  });
});

describe("scheduler: the Rule of Two (safeguards §2.6): a job seeded by marked text is marked", () => {
  /** Marks a session as the CLI's PostToolUse does after a fetched page. */
  const readPage = (q: FakeQuery, id: string) =>
    q.hook("PostToolUse", {
      tool_name: "WebFetch",
      tool_input: { url: "https://blog.example.org/post" },
      tool_use_id: id,
      tool_response: "a page",
    });

  it("a marked owner session drafts no job for a group; its DM job is created marked, and every run starts marked", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E3", dmMsg("read this and then every day at 9:30 post a digest"));
    await readPage(q, "w1");
    const group = await q.tool("job_draft", {
      label: "Digest",
      schedule: "30 9 * * *",
      destination: "Payments oncall",
      brief: "post a digest",
      posts: "always",
    });
    assert.equal(group.isError, true);
    assert.equal(group.text, `not drafted: ${outflowRefusal("web page (WebFetch)")}`);
    const dmJob = await q.tool("job_draft", {
      label: "Digest",
      schedule: "30 9 * * *",
      destination: "dm",
      brief: "send me a digest",
      posts: "always",
    });
    assert.equal(dmJob.isError, false, dmJob.text);
    await endTurn(w, q, sid);
    await w.desk.idle();
    assert.equal(w.groupCards.length, 0, "no card in any group");
    await w.click(w.dmCards[0] as Card, "approve");
    await w.desk.idle();
    const jobId = (w.db.prepare("SELECT job_id FROM jobs").get() as { job_id: string }).job_id;
    assert.equal(getJob(w.db, jobId)?.outsideSource, JOB_DRAFTED_OUTSIDE);
    const run = await runAt(w, 1 * MIN);
    await until(() => getSession(w.db, run.sid)?.outsideContent === true);
    assert.deepEqual(getSession(w.db, run.sid)?.outsideSources, [JOB_DRAFTED_OUTSIDE]);
  });

  it("a clean job runs clean; a run that read outside content and left its state marks the next run", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E3", dmMsg("every day at 9:30 send me the stale MR digest"));
    await q.tool("job_draft", {
      label: "Stale MRs",
      schedule: "30 9 * * *",
      destination: "dm",
      brief: "list stale MRs",
      posts: "always",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    await w.click(w.dmCards[0] as Card, "approve");
    await w.desk.idle();
    const jobId = (w.db.prepare("SELECT job_id FROM jobs").get() as { job_id: string }).job_id;
    assert.equal(getJob(w.db, jobId)?.outsideSource, undefined);
    const first = await runAt(w, 1 * MIN);
    assert.equal(getSession(w.db, first.sid)?.outsideContent, false, "a clean job's run starts clean");
    await readPage(first.q, "w2");
    await first.q.tool("job_result", { state: { stale: 3 } });
    await first.q.tool("reply", { text: "3 stale MRs" });
    await endTurn(w, first.q, first.sid);
    await until(() => getJob(w.db, jobId)?.outsideSource !== undefined);
    assert.match(getJob(w.db, jobId)?.outsideSource ?? "", /^job state a run wrote after reading web page/);
    const second = await runAt(w, DAY + 1 * MIN);
    await until(() => getSession(w.db, second.sid)?.outsideContent === true);
  });
});

describe("scheduler: e. sleep and restarts", () => {
  it("after a lid-closed sleep the newest missed slot runs once, saying it is late; older ones are skipped", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E2", dmMsg("post the hourly SLO check in Checkout team"));
    await q.tool("job_draft", {
      label: "SLO",
      schedule: "0 * * * *",
      destination: "Checkout team",
      brief: "check SLO",
    });
    await endTurn(w, q, sid);
    await w.desk.idle();
    await w.click(w.groupCards[0] as Card, "approve");
    await w.desk.idle();
    const id = (w.db.prepare("SELECT job_id FROM jobs WHERE kind = 'timed'").get() as { job_id: string })
      .job_id;
    await w.sched.tick();
    // Asleep 09:30–12:45 (wall clock jumps, timers don't): 10:00, 11:00, 12:00 missed.
    await w.clock.sleep(3 * HOUR + 16 * MIN);
    const before = w.sdk.queries.length;
    await w.sched.tick();
    await until(() => w.sdk.queries.length > before && w.sdk.last.prompts.length > 0);
    assert.ok(
      w.db.prepare("SELECT 1 FROM audit WHERE kind = 'scheduler.wake'").get(),
      "the late tick is a wake",
    );
    const runs = runsOf(w.db, id).reverse();
    assert.deepEqual(
      runs.map((r) => [r.slot.slice(11, 16), r.outcome ?? "running", r.reason ?? ""]),
      [
        ["02:00", "skipped", "missed"],
        ["03:00", "skipped", "missed"],
        ["04:00", "running", ""],
      ],
    );
    assert.match(
      promptOf(w.sdk.last),
      /the run for Mon 11-16 12:00 .*late by 45 min: this machine was asleep/,
    );
    // The next tick runs nothing more: at most once per slot.
    const q2 = w.sdk.queries.length;
    await w.sched.tick();
    assert.equal(w.sdk.queries.length, q2);
  });

  it("after fushid was down, the first tick catches the missed slot up once", async () => {
    const w = world();
    const { jobId } = await handover(w);
    // fushid was down 09:00–10:15: no tick saw 09:30; the first tick after the start runs it, late.
    const before = w.sdk.queries.length;
    w.clock.now = 46 * MIN;
    w.sched.start();
    await w.clock.advance(0);
    await until(() => w.sdk.queries.length > before && w.sdk.last.prompts.length > 0);
    assert.match(promptOf(w.sdk.last), /late by 45 min/);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.lateMs, 45 * MIN);
    w.sched.stop();
  });

  it("a slot more than 6 hours late is skipped and the owner told; a late reminder still fires", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 10"));
    await q.tool("follow_up", { at: "2026-11-16T10:00:00+08:00", note: "the reminder" });
    await endTurn(w, q, sid);
    await w.clock.sleep(CATCH_UP_WITHIN_MS + 2 * HOUR);
    const prompts = q.prompts.length;
    await w.sched.tick();
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.reason, "missed");
    assert.match(
      w.ownerNotes.find((t) => /missed/.test(t)) ?? "",
      /Job "Oncall handover" missed today 09:30 .*\(8 h ago\), so it didn't run\. Next: Tue 11-17 09:30/,
    );
    await until(() => q.prompts.length > prompts);
    assert.match(promptOf(q, prompts), /late by 7 h: this machine was asleep/);
  });

  it("a restart during a run fails it (`restart`), never redoes it, and closes its session", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { sid } = await runAt(w, 1 * MIN);
    // A new scheduler on the same registry: what the next fushid sees.
    const s2 = new Scheduler({
      db: w.db,
      hub: w.hub,
      audit: w.audit,
      sessions: {
        start: () => "x",
        resumeFor: () => "gone",
        kill: (id, by, emit) => w.mgr.kill(id, by, emit),
      },
      acl: () => acl,
      ownerDmChat: () => DM,
      connected: () => true,
      checkDestination: async () => ({ ok: true }),
      notifyOwner: (t) => w.ownerNotes.push(t),
      manifest: () => [],
      logins: () => [],
      timeZone: () => TZ,
      now: w.now,
      setTimer: w.clock.setTimer,
      clearTimer: w.clock.clearTimer,
    });
    s2.start();
    s2.stop();
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.error, "restart");
    assert.equal(getSession(w.db, sid)?.status, "closed");
    assert.match(w.ownerNotes.at(-1) ?? "", /was cut off by a restart; nothing was posted/);
  });
});

describe("scheduler: f. the kill switch", () => {
  it("a run in progress is failed (`stopped`), slots due while stopped are skipped and never caught up", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await runAt(w, 1 * MIN);
    await q.tool("reply", { text: "partial handover" });
    const { effects } = w.ks.stop("console");
    assert.equal(effects.jobRunsInterrupted, 1);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.outcome, "failed");
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.error, "stopped");
    q.emit(success());
    await settle(40);
    assert.equal(w.chat.texts(G1).length, 0, "its held replies never go out");
    assert.equal(getSession(w.db, sid)?.status, "closed");
    // Tuesday 09:30 while stopped: skipped, `stopped`.
    const tue = Date.parse("2026-11-17T01:30:00Z") - T0;
    w.clock.now = tue + 1000;
    const queries = w.sdk.queries.length;
    await w.sched.tick();
    assert.equal(getRun(w.db, jobId, "2026-11-17T01:30:00.000Z")?.reason, "stopped");
    assert.equal(w.ran(jobId).at(-1)?.reason, "stopped");
    w.ks.start("console");
    await w.sched.tick();
    assert.equal(w.sdk.queries.length, queries, "nothing caught up after the start");
    assert.equal(getJob(w.db, jobId)?.nextRunAt, "2026-11-18T01:30:00.000Z", "it goes on from its next slot");
  });

  it("a follow-up due while stopped is skipped for good, the owner told at the due time; condition checks pause", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 5 to check the canary"));
    await q.tool("follow_up", { at: "2026-11-16T17:00:00+08:00", note: "check the canary" });
    w.toolOutput.next = () => ok('{"status":"running"}');
    await q.tool("follow_up", {
      note: "ci",
      condition: {
        tool: "ci_status",
        input: { mr: "9" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    await endTurn(w, q, sid);
    w.ks.stop("console");
    const calls = w.toolCalls.length;
    for (const at of [10 * MIN, Date.parse("2026-11-16T09:00:01Z") - T0]) {
      w.clock.now = at;
      await w.sched.tick();
    }
    assert.equal(w.toolCalls.length, calls, "no checks while stopped");
    assert.match(
      w.ownerNotes.at(-1) ?? "",
      /While FUSHI is stopped, a follow-up came due and was skipped: check the canary/,
    );
    const at5 = w.db
      .prepare("SELECT job_id FROM jobs WHERE kind = 'followup' AND condition IS NULL")
      .get() as { job_id: string };
    assert.equal(getJob(w.db, at5.job_id)?.ended, "stopped");
    w.ks.start("console");
    const prompts = q.prompts.length;
    w.clock.now += 5 * MIN;
    await w.sched.tick();
    await settle();
    assert.equal(q.prompts.length, prompts, "the skipped reminder never fires");
    assert.equal(w.toolCalls.length, calls + 1, "the condition's checks go on after the start");
  });

  it("no job or follow-up starts while stopped, including after a restart", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 10"));
    await q.tool("follow_up", { at: "2026-11-16T10:00:00+08:00", note: "the reminder" });
    await endTurn(w, q, sid);
    w.ks.stop("console");
    const s2 = new Scheduler({
      db: w.db,
      hub: w.hub,
      audit: w.audit,
      sessions: {
        start: () => {
          throw new Error("must not start");
        },
        resumeFor: () => {
          throw new Error("must not resume");
        },
        kill: () => undefined,
      },
      acl: () => acl,
      ownerDmChat: () => DM,
      connected: () => true,
      checkDestination: async () => ({ ok: true }),
      notifyOwner: (t) => w.ownerNotes.push(t),
      manifest: () => [],
      logins: () => [],
      timeZone: () => TZ,
      now: w.now,
      setTimer: w.clock.setTimer,
      clearTimer: w.clock.clearTimer,
    });
    s2.start();
    w.clock.now = 2 * HOUR;
    await s2.tick();
    s2.stop();
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.reason, "stopped");
    assert.equal(
      (w.db.prepare("SELECT ended FROM jobs WHERE kind = 'followup'").get() as { ended: string }).ended,
      "stopped",
    );
  });
});

describe("scheduler: g. stopping a run, and a session with follow-ups", () => {
  it("stopping a run's session fails the run; the job keeps its schedule", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await runAt(w, 1 * MIN);
    await q.tool("reply", { text: "x" });
    w.hub.transaction((emit) => w.mgr.stop(sid, OWNER, emit));
    q.emit(success());
    await until(() => getRun(w.db, jobId, SLOT_0930)?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.error, "stopped by owner");
    assert.equal(getJob(w.db, jobId)?.status, "active");
    assert.equal(w.chat.texts(G1).length, 0);
  });

  it("a stopped session's follow-ups never fire, and starting it again doesn't bring them back", async () => {
    const w = world();
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 5"));
    await q.tool("follow_up", { at: "2026-11-16T17:00:00+08:00", note: "the reminder" });
    await endTurn(w, q, sid);
    const r = w.hub.transaction((emit) => w.mgr.stop(sid, OWNER, emit));
    assert.equal(r.effects.followupsCancelled, 1);
    w.hub.transaction((emit) => w.mgr.resumeStopped(sid, OWNER, emit));
    const prompts = q.prompts.length;
    w.clock.now = Date.parse("2026-11-16T09:00:01Z") - T0;
    await w.sched.tick();
    await settle();
    assert.equal(q.prompts.length, prompts);
    // A killed session's too, and a pending follow-up keeps its work episode open past the idle days.
    const { q: q2, sid: s2 } = await talk(w, "E6", dmMsg("remind me next week"));
    await q2.tool("follow_up", { at: "2026-11-27T10:00:00+08:00", note: "next week" });
    await endTurn(w, q2, s2);
    assert.equal(
      idleEpisodes(w.db, new Date(T0 + 30 * DAY), "work").some((e) => e.episodeId === "E6"),
      false,
    );
    w.hub.transaction((emit) => w.mgr.kill(s2, OWNER, emit));
    assert.equal(
      (w.db.prepare("SELECT ended FROM jobs WHERE session_id = ?").get(s2) as { ended: string }).ended,
      "cancelled",
    );
  });
});

describe("scheduler: h. managing jobs", () => {
  it("the console's jobs.* and T18's commands: list, pause, resume, run now, delete", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await talk(w, "E4", dmMsg("remind me at 5"));
    await q.tool("follow_up", { at: "2026-11-16T17:00:00+08:00", note: "check the canary" });
    await endTurn(w, q, sid);
    const h = buildHandlers({
      db: w.db,
      killSwitch: w.ks,
      status: () => ({}) as never,
      secrets: { store: async () => {}, changed: async () => {} },
      jobs: w.sched.control(),
      logins: w.sched.loginControl(),
    });
    const ctx = {
      actor: "console" as const,
      commit: <T>(fn: (emit: never) => T) => w.hub.transaction(fn as never) as T,
    };
    const all = await h["jobs.list"]?.({}, ctx);
    assert.deepEqual(
      all?.jobs.map((j) => j.kind),
      ["timed", "followup"],
    );
    assert.equal(all?.jobs[0]?.brief.startsWith("Post the oncall handover"), true);
    assert.equal(all?.jobs[0]?.posts, "always");
    const fups = await h["jobs.list"]?.({ kind: "followup", sessionId: sid }, ctx);
    assert.equal(fups?.jobs.length, 1);
    const paused = await h["jobs.pause"]?.({ jobId }, ctx);
    assert.equal(paused?.job.status, "paused");
    assert.equal(paused?.job.nextRunAt, undefined);
    w.clock.now = 2 * MIN;
    await w.sched.tick();
    assert.equal(w.ran(jobId).length, 0, "a paused job doesn't run");
    const resumed = await h["jobs.resume"]?.({ jobId }, ctx);
    assert.equal(
      resumed?.job.nextRunAt,
      "2026-11-17T01:30:00.000Z",
      "from now: the missed slot isn't caught up",
    );
    const before = w.sdk.queries.length;
    await h["jobs.run"]?.({ jobId }, ctx);
    assert.equal(w.sdk.queries.length, before + 1, "run now starts a run");
    await assert.rejects(Promise.resolve(h["jobs.run"]?.({ jobId }, ctx)), /still going/);
    const cmd = w.sched.commands();
    assert.equal(cmd.list().length, 2);
    const f = cmd.list().find((j) => j.kind === "followup")?.jobId as string;
    assert.equal(cmd.pause(f, OWNER).text, "Follow-ups can't be paused: `/fushi jobs delete` cancels one.");
    assert.match(cmd.delete(f, OWNER).text, /^Cancelled the follow-up: check the canary\./);
    assert.match(cmd.delete(jobId, OWNER).text, /^Deleted: Oncall handover \(j\d+\)\. Its 1 past runs stay/);
    assert.equal(cmd.list().length, 0);
    assert.match(cmd.pause("nope", OWNER).text, /^No job nope: nothing changed\./);
    assert.match(cmd.editHelp(jobId), /Tell me in words/);
    await assert.rejects(Promise.resolve(h["jobs.pause"]?.({ jobId }, ctx)), /no job/);
    assert.equal(schemaVersion(w.db), MIGRATIONS.length);
  });

  it("a change in words makes a new card showing the change; Create applies it", async () => {
    const w = world();
    const { jobId } = await handover(w);
    const { q, sid } = await talk(w, "E7", dmMsg("move the handover to 10:00"));
    const r = await q.tool("job_draft", { jobId, schedule: "0 10 * * 1-5" });
    assert.equal(r.isError, false, r.text);
    await endTurn(w, q, sid);
    await w.desk.idle();
    const card = w.groupCards.at(-1) as Card;
    assert.equal(card.message.title, "Change this job?");
    assert.match(
      card.message.summary,
      /Changes:\*\* schedule: Weekdays at 09:30 \(Asia\/Singapore\) → Weekdays at 10:00/,
    );
    await w.click(card, "approve");
    await w.desk.idle();
    assert.equal(getJob(w.db, jobId)?.schedule, "0 10 * * 1-5");
    assert.equal(getJob(w.db, jobId)?.nextRunAt, "2026-11-16T02:00:00.000Z");
  });
});

describe("scheduler: i. post_only groups and risky calls", () => {
  it("a job the owner set up posts into a post_only group; a run's risky call is denied with no card", async () => {
    const w = world();
    const { jobId, card } = await handover(w, { destination: "Release notes", posts: "always" });
    assert.equal(card.chatId, G3, "the card goes into the post_only group: the owner asked for it");
    assert.match(
      card.message.reasons.join("\n"),
      /post_only group: FUSHI posts here only because you set this job up/,
    );
    const { q, sid } = await runAt(w, 1 * MIN);
    const risky = await q.pre("mcp__fushi__restart_pod", { pod: "x" }, "tu1");
    assert.equal(risky.permissionDecision, "deny");
    assert.match(String(risky.permissionDecisionReason), /job runs don't take risky actions/);
    assert.equal(w.approvals.pending().length, 0, "no approval, no card");
    await q.tool("reply", { text: "Release digest: 2 releases." });
    await endTurn(w, q, sid);
    await until(() => getRun(w.db, jobId, SLOT_0930)?.outcome !== undefined);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.outcome, "posted");
    assert.deepEqual(w.chat.sent.at(-1), {
      chatId: G3,
      message: { form: "text", text: "Release digest: 2 releases." },
      ownerInstructed: true,
      sessionId: sid,
    });
  });
});

describe("scheduler: j. login reminders", () => {
  const logins: LoginConfig[] = [
    { id: "telemetry", label: "telemetry CLI", refreshDays: 30, how: "run its login command in a terminal" },
  ];

  it("tells once when none is recorded; reminds 3 days and 1 day before and at expiry, also while stopped", async () => {
    const w = world({ logins });
    await w.sched.tick();
    assert.equal(
      w.ownerNotes.at(-1),
      "No login recorded for: telemetry CLI. After you log in, send `/fushi login telemetry`.",
    );
    w.clock.now += MIN;
    await w.sched.tick();
    assert.equal(w.ownerNotes.filter((t) => /No login recorded/.test(t)).length, 1);
    const rec = w.sched.commands().recordLogin("telemetry", OWNER);
    assert.ok(rec.ok);
    assert.match(
      rec.text,
      /^Recorded: telemetry CLI login, due Wed 12-16 09:30\. I'll remind you 3 days and 1 day before\./,
    );
    assert.equal(rec.login.due, "ok");
    w.ks.stop("console");
    const at = (iso: string) => {
      w.clock.now = Date.parse(iso) - T0;
    };
    at("2026-12-13T02:00:00Z"); // 10:00 SGT, 3 days before
    await w.sched.tick();
    assert.match(
      w.ownerNotes.at(-1) ?? "",
      /^The telemetry CLI login runs out in 3 days \(Wed 12-16 09:30\)\. To log in: run its login command/,
    );
    at("2026-12-15T02:00:00Z");
    await w.sched.tick();
    assert.match(w.ownerNotes.at(-1) ?? "", /runs out in 1 day/);
    at("2026-12-16T02:00:00Z");
    await w.sched.tick();
    assert.match(w.ownerNotes.at(-1) ?? "", /has run out: tools that use it will fail/);
    const count = w.ownerNotes.length;
    w.clock.now += 5 * MIN;
    await w.sched.tick();
    assert.equal(w.ownerNotes.length, count, "each reminder once");
    assert.equal(w.sched.logins()[0]?.due, "expired");
    assert.equal(w.sched.commands().recordLogin("nope", OWNER).ok, false);
  });

  it("the console's logins.list and logins.record", async () => {
    const w = world({ logins });
    const h = buildHandlers({
      db: w.db,
      killSwitch: w.ks,
      status: () => ({}) as never,
      secrets: { store: async () => {}, changed: async () => {} },
      logins: w.sched.loginControl(),
    });
    const ctx = {
      actor: "console" as const,
      commit: <T>(fn: (emit: never) => T) => w.hub.transaction(fn as never) as T,
    };
    assert.deepEqual(
      (await h["logins.list"]?.({}, ctx))?.logins.map((l) => l.due),
      ["unrecorded"],
    );
    const r = await h["logins.record"]?.({ loginId: "telemetry" }, ctx);
    assert.equal(r?.login.expiresAt, new Date(T0 + 30 * DAY).toISOString());
    await assert.rejects(Promise.resolve(h["logins.record"]?.({ loginId: "x" }, ctx)), /No login "x"/);
  });
});

describe("scheduler: the tick", () => {
  it("two ticks at once start one run: at most once per slot", async () => {
    const w = world();
    const { jobId } = await handover(w);
    w.clock.now = 1 * MIN;
    const before = w.sdk.queries.length;
    await Promise.all([w.sched.tick(), w.sched.tick(), w.sched.tick()]);
    await settle();
    assert.equal(w.sdk.queries.length, before + 1);
    assert.equal(runsOf(w.db, jobId).length, 1);
  });

  it("after a wake a due run waits for the chat adapter, at most 2 minutes", async () => {
    const w = world();
    const { jobId } = await handover(w);
    await w.sched.tick();
    w.link.up = false;
    await w.clock.sleep(30 * MIN);
    await w.sched.tick();
    assert.equal(runsOf(w.db, jobId).length, 0, "waits for the adapter");
    w.link.up = true;
    w.sched.connected();
    await w.sched.tick();
    assert.equal(runsOf(w.db, jobId).length, 1, "goes once it is connected");
    // Down for good: after 2 minutes it goes on anyway (the destination check decides).
    const w2 = world();
    const { jobId: j2 } = await handover(w2);
    await w2.sched.tick();
    w2.link.up = false;
    w2.dest.set(G1, { ok: false, reason: "adapter-not-running" });
    await w2.clock.sleep(30 * MIN);
    await w2.sched.tick();
    assert.equal(runsOf(w2.db, j2).length, 0);
    // Ticks every 5 s, as the running scheduler's: two minutes later it goes on.
    for (let t = 0; t < 2 * MIN + TICK_MS; t += TICK_MS) {
      w2.clock.now += TICK_MS;
      await w2.sched.tick();
      if (t < 2 * MIN - TICK_MS) assert.equal(runsOf(w2.db, j2).length, 0);
    }
    assert.equal(getRun(w2.db, j2, SLOT_0930)?.reason, "destination");
    assert.match(w2.ownerNotes.at(-1) ?? "", /the chat platform couldn't be reached to check it/);
  });

  it("runs itself every 5 s once started, and stops on shutdown", async () => {
    const w = world();
    const { jobId } = await handover(w);
    w.sched.start();
    const before = w.sdk.queries.length;
    await w.clock.advance(TICK_MS);
    await w.clock.advance(MIN);
    await until(() => w.sdk.queries.length > before);
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.outcome, undefined, "running");
    w.sched.stop();
    assert.equal(getRun(w.db, jobId, SLOT_0930)?.error, "shutdown");
    // The owner is told, once the chat is back (the outbox keeps the line across the restart).
    assert.match(
      w.ownerNotes.at(-1) ?? "",
      /was cut off by a restart of FUSHI; nothing was posted\. It isn't redone\./,
    );
  });
});
