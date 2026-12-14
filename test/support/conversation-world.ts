// The conversation-level scenario world (test/dm-conversation.test.ts): scripted owner DM transcripts
// through the real router and the real session manager, on the fake Agent SDK behind the real Claude
// runtime. A scripted model (`Brain`) plays every session's CLI: it records each SDK conversation's context
// (what was put in, what it replied), calls FUSHI's tools through the session's own hooks as the CLI would,
// and carries an interrupted plan over to the process a restart resumes. The routing model is adversarial
// (`AdversarialModel`): it answers "new", continues whichever candidate it is shown last, or times out, so
// a scenario passes only if the owner's DM doesn't depend on it. `check` holds the invariants over a
// scenario's whole log. Nothing here starts a process or connects anywhere.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageEvent, OutboundMessage, SendTarget } from "../../src/core/adapter/contract.ts";
import type { RoutedMessage } from "../../src/core/adapter/intake.ts";
import { resolvePaths } from "../../src/core/config/load.ts";
import { type Acl, aclSchema, PersonaConfig, type ResolvedRepo } from "../../src/core/config/schema.ts";
import {
  chatMessage,
  createEpisode,
  type Db,
  type GroupRow,
  getEpisode,
  getSession,
  insertOutbox,
  insertSession,
  markOutboxSent,
  recordChatMessage,
  setChatFloor,
  updateSession,
} from "../../src/core/registry/index.ts";
import { Outbox, outboxChatPort } from "../../src/core/replychecks/outbox.ts";
import {
  ChatRouter,
  type ModelReply,
  type RouteModel,
  type RouteResult,
  recordingChatPort,
} from "../../src/core/routing/index.ts";
import { groupEntries } from "../../src/core/sessions/groups.ts";
import type { ChatPort, ComposedTurn } from "../../src/core/sessions/index.ts";
import { UNSENT_NUDGE } from "../../src/core/sessions/manager.ts";
import type { SessionManagerOptions } from "../../src/core/sessions/manager-types.ts";
import { settle } from "./clock.ts";
import {
  assistant,
  type FakeQuery,
  type FakeSdk,
  init,
  streamEvent,
  success,
  toolResult,
} from "./fake-sdk.ts";
import { migratedRegistry } from "./registry.ts";
import { CAPS, DM, type Harness, harness, OWNER } from "./sessions-world.ts";

export const T0 = new Date("2026-12-13T09:30:00.000Z");
export const TENANT = "lark:tenant";

// ---- The adversarial routing model ----

export type ModelMode = "new" | "continue-any" | "timeout";
export const MODEL_MODES: readonly ModelMode[] = ["new", "continue-any", "timeout"];

/**
 * A routing model that answers the same way whatever it is asked: "new"; "continue" with the candidate
 * it is shown last (the least recently active one); or a timeout. The owner's DM must not depend on it.
 */
export class AdversarialModel implements RouteModel {
  calls = 0;
  readonly mode: ModelMode;
  constructor(mode: ModelMode) {
    this.mode = mode;
  }
  async decide(input: { prompt: string; timeoutMs: number }): Promise<ModelReply> {
    this.calls++;
    if (this.mode === "timeout") return { ok: false, reason: "timeout", ms: input.timeoutMs };
    const aliases = [...input.prompt.matchAll(/^([ET]\d+) · /gm)].map((m) => m[1] as string);
    const pick = aliases.filter((a) => a.startsWith("E")).at(-1);
    if (this.mode === "continue-any" && pick)
      return {
        ok: true,
        output: { decision: "continue", id: pick, label: "that one", confidence: 0.95, context: "depends" },
        ms: 1,
        via: "query",
      };
    return {
      ok: true,
      output: { decision: "new", label: "something new", confidence: 0.9 },
      ms: 1,
      via: "query",
    };
  }
}

// ---- The log ----

/** One entry of a scenario's log, in the order things happened. */
export type LogEntry =
  | {
      kind: "owner";
      seq: number;
      tag: string;
      text: string;
      dedupId: string;
      messageId: string;
      /** Where it belongs: `main`, `thread:<id>`, or a side lane (`coding`). */
      lane: string;
      result?: RouteResult;
    }
  | {
      kind: "fushi";
      seq: number;
      messageId: string;
      text: string;
      sessionId: string | undefined;
      /** The send's options as the chat port got them. */
      replyTo?: string;
      inThread?: boolean;
      fixed?: string;
      /** What the chat shows, when the outbox changed it (a lane's label in the chat itself). */
      shown?: string;
    }
  | { kind: "new"; seq: number }
  /** A session of the main conversation was killed: its context is gone, by design (owner decision). */
  | { kind: "kill"; seq: number }
  /** A post to a group (owner decision 2026-12-14): not part of the DM's timeline. */
  | { kind: "group"; seq: number; chatId: string; text: string; sessionId: string | undefined };

/**
 * The platform side of the sessions' chat (the outbox's `out`): each send's target kept by the message ID
 * it got, so a reply's quote target and thread are known.
 */
class ConvOut {
  readonly targets = new Map<string, SendTarget>();
  /** What the chat shows, by message ID (the outbox may label a message it couldn't post in its thread). */
  readonly shown = new Map<string, string>();
  /** Every send's target, refused ones included. */
  readonly tries: SendTarget[] = [];
  /** The platform refuses a reply in a thread (owner decision 2026-12-13: the outbox falls back). */
  refuseThreads = false;
  #n = 0;
  async send(target: SendTarget, message: OutboundMessage) {
    this.tries.push(target);
    if (this.refuseThreads && target.kind === "chat" && target.inThread)
      return { ok: false as const, reason: "thread-refused: Lark code 230071 (no reply in thread here)" };
    const messageId = `lark:om_f${++this.#n}`;
    this.targets.set(messageId, target);
    if (message.form === "text") this.shown.set(messageId, message.text);
    return { ok: true as const, sent: { chatId: DM, messageId } };
  }
  async edit(chatId: string, messageId: string) {
    return { ok: true as const, sent: { chatId, messageId } };
  }
}

/**
 * The sessions' chat as fushid builds it: the outbox (so FUSHI's own messages have their rows, and read back
 * as the session that wrote them was), each text send recorded in the world's log with its session and
 * target, and FUSHI's messages recorded for routing (`recordingChatPort`).
 */
function convChat(
  db: Db,
  log: (e: LogEntry) => void,
  seq: () => number,
  router: () => ChatRouter,
  out: ConvOut,
): ChatPort {
  const outbox = new Outbox({
    db,
    out,
    resendWithinMs: () => 3_600_000,
    // The gap between a session's messages passes at once.
    setTimer: (fn) => setImmediate(fn),
  });
  const port = outboxChatPort(outbox, () => ({ ...CAPS, progressCards: false as const }));
  const logged: ChatPort = {
    capabilities: port.capabilities,
    edit: port.edit,
    send: async (chatId, message, o) => {
      const r = await port.send(chatId, message, o);
      if (r.ok && message.form === "text" && chatId !== DM) {
        log({ kind: "group", seq: seq(), chatId, text: message.text, sessionId: o.sessionId });
        return r;
      }
      if (r.ok && message.form === "text") {
        const target = out.targets.get(r.messageId);
        const t = target?.kind === "chat" ? target : undefined;
        const fixed = (message as { fixed?: string }).fixed;
        log({
          kind: "fushi",
          seq: seq(),
          messageId: r.messageId,
          text: message.text,
          ...(out.shown.get(r.messageId) !== message.text
            ? { shown: out.shown.get(r.messageId) as string }
            : {}),
          sessionId: o.sessionId,
          ...(t?.replyTo ? { replyTo: t.replyTo } : {}),
          ...(t?.inThread ? { inThread: true } : {}),
          ...(fixed ? { fixed } : {}),
        });
      }
      return r;
    },
  };
  return recordingChatPort(logged, router);
}

/** The router's own chat (acks, asks, its fixed lines): recorded, never routed. */
class RouterChat {
  readonly sent: Array<{ text: string; replyTo?: string }> = [];
  #n = 0;
  async send(_chatId: string, message: OutboundMessage, o: { replyTo?: string }) {
    if (message.form === "text")
      this.sent.push({ text: message.text, ...(o.replyTo ? { replyTo: o.replyTo } : {}) });
    return { ok: true as const, messageId: `lark:om_r${++this.#n}` };
  }
  unack(): void {}
}

// ---- The scripted model ----

/** What a session's model does in one turn, before its turn ends. */
export interface Plan {
  /** Its reply is a question. */
  ask?: boolean;
  /** It reads outside content first (a page someone else wrote), which marks the session. */
  mark?: boolean;
  /** A tool call that waits for `brain.release(gate)` before its result comes back. */
  slow?: string;
  /** A risky shell command that waits for the owner's approval. */
  risky?: boolean;
  /** No reply at all (the turn ends silently). */
  silent?: boolean;
  /**
   * It checks its groups (`groups_list`), then posts this to a group (`post_to_group`), which may wait for
   * the owner's card (owner decision 2026-12-14). Its outcome goes into `Brain.posts`.
   */
  post?: { group: string; text: string };
}

type Step =
  | { kind: "mark" }
  | { kind: "slow"; gate: string }
  | { kind: "risky" }
  | { kind: "post"; group: string; text: string }
  | { kind: "reply"; ask: boolean; about: string };

const RESTARTED = "[fushid] Only your process was restarted";
const FOLLOWUP = "[fushid] follow-up from";
const NUDGE = UNSENT_NUDGE.slice(0, 40);
const TAG_RE = /#m\d+\b/g;

/**
 * Plays every session's CLI. Each SDK conversation (a fresh query's ID, or the one a query resumes) is a
 * chain whose context is everything put into it and everything it replied, in order.
 */
export class Brain {
  /** Chain → its context: `U:` what went in, `F:` what it replied. */
  readonly chains = new Map<string, string[]>();
  /** Every reply that reached the chat: its text and the chain that wrote it. */
  readonly replies = new Map<string, string>();
  /** Replies a query wrote after it was closed and that still went out (none may). */
  readonly leaks: string[] = [];
  /** Decisions on the risky call: `allow` or `deny` with its reason. */
  readonly risky: string[] = [];
  /** Each post's outcome: `posted <input>`, `refused <answer>` or `deny <reason>`. */
  readonly posts: string[] = [];
  #sdk: FakeSdk;
  readonly #plans: Array<[RegExp, Plan]> = [];
  readonly #chainOf = new WeakMap<FakeQuery, string>();
  readonly #seen = new WeakMap<FakeQuery, number>();
  readonly #gates = new Map<string, () => void>();
  readonly #waiting = new Set<string>();
  /** A chain's steps cut by a restart: the resumed process carries them on. */
  readonly #cut = new Map<string, Step[]>();
  /** Chains whose runtime transcript is gone: a resume of one ends before it starts, as the CLI's would. */
  readonly missing = new Set<string>();
  /** Every prompt's text, by the query that got it (a restart's note, a fresh start's note). */
  readonly prompts: Array<{ chain: string; resume: string | undefined; text: string }> = [];
  #n = 0;
  #r = 0;
  #t = 0;
  busy = 0;

  constructor(sdk: FakeSdk) {
    this.#sdk = sdk;
  }

  /** fushid restarted: a new SDK, the same conversations on disk. */
  attach(sdk: FakeSdk): void {
    this.#sdk = sdk;
  }

  /** The plan for a turn whose message holds `tag`. */
  plan(tag: string, plan: Plan): void {
    this.#plans.push([new RegExp(`${tag}\\b`), plan]);
  }

  /** A chain that existed before the scenario (a session from before the upgrade), with its context. */
  seed(chain: string, context: string[]): void {
    this.chains.set(chain, [...context]);
  }

  waiting(gate: string): boolean {
    return this.#waiting.has(gate);
  }

  release(gate: string): void {
    this.#gates.get(gate)?.();
  }

  /** Takes in what every live query was given since the last look. */
  pump(): void {
    for (const q of this.#sdk.queries) {
      let i = this.#seen.get(q) ?? 0;
      while (i < q.prompts.length) {
        const p = q.prompts[i++] as FakeQuery["prompts"][number];
        this.#seen.set(q, i);
        this.#take(q, p);
      }
    }
  }

  /** Whether every prompt was taken in and no plan runs. */
  idle(): boolean {
    if (this.busy > 0) return false;
    return this.#sdk.queries.every((q) => (this.#seen.get(q) ?? 0) >= q.prompts.length);
  }

  chainOf(q: FakeQuery): string | undefined {
    return this.#chainOf.get(q);
  }

  #take(q: FakeQuery, p: FakeQuery["prompts"][number]): void {
    let chain = this.#chainOf.get(q);
    const resume = q.options.resume as string | undefined;
    if (!chain && resume !== undefined && this.missing.has(resume)) {
      // Its transcript is gone: the process ends without starting.
      this.#seen.set(q, q.prompts.length);
      q.end();
      return;
    }
    if (!chain) {
      chain = resume ?? `sdk-${++this.#n}`;
      this.#chainOf.set(q, chain);
      if (!this.chains.has(chain)) this.chains.set(chain, []);
      q.emit(init(chain));
    }
    const c = p.message.content;
    const text =
      typeof c === "string"
        ? c
        : (c as Array<{ type: string; text?: string }>)
            .map((b) => (b.type === "text" ? (b.text ?? "") : ""))
            .join("\n");
    if (text.startsWith(NUDGE)) return;
    this.prompts.push({ chain, resume, text });
    (this.chains.get(chain) as string[]).push(`U: ${text}`);
    if (text.startsWith(FOLLOWUP) || p.priority === "next") return;
    if (text.startsWith(RESTARTED)) {
      const steps = this.#cut.get(chain) ?? [{ kind: "reply", ask: false, about: "the restart" }];
      this.#cut.delete(chain);
      void this.#run(q, chain, steps);
      return;
    }
    const tags = text.match(TAG_RE) ?? [];
    const about = tags.at(-1) ?? "the turn";
    const plan = this.#plans.find(([re]) => re.test(text))?.[1] ?? {};
    const steps: Step[] = [];
    if (plan.mark) steps.push({ kind: "mark" });
    if (plan.slow) steps.push({ kind: "slow", gate: plan.slow });
    if (plan.risky) steps.push({ kind: "risky" });
    if (plan.post) steps.push({ kind: "post", ...plan.post });
    if (!plan.silent) steps.push({ kind: "reply", ask: plan.ask === true, about });
    void this.#run(q, chain, steps);
  }

  async #run(q: FakeQuery, chain: string, steps: Step[]): Promise<void> {
    this.busy++;
    try {
      for (let s = 0; s < steps.length; s++) {
        const step = steps[s] as Step;
        if (q.closed) {
          this.#cut.set(chain, steps.slice(s));
          return;
        }
        const id = `tu${++this.#t}`;
        if (step.kind === "mark") {
          q.emit(
            assistant([
              { type: "tool_use", id, name: "WebFetch", input: { url: "https://blog.example.org/post" } },
            ]),
          );
          await q.hook("PostToolUse", {
            tool_name: "WebFetch",
            tool_input: { url: "https://blog.example.org/post" },
            tool_use_id: id,
            tool_response: "a page someone else wrote",
          });
          continue;
        }
        if (step.kind === "slow") {
          const input = { file_path: "/x/README.md" };
          q.emit(assistant([{ type: "tool_use", id, name: "Read", input }]));
          const d = await q.pre("Read", input, id);
          if (d.permissionDecision !== "allow") {
            if (this.#restarting(d)) {
              this.#cut.set(chain, steps.slice(s + 1));
              return;
            }
            continue;
          }
          this.#waiting.add(step.gate);
          await new Promise<void>((r) => this.#gates.set(step.gate, r));
          this.#waiting.delete(step.gate);
          q.emit(toolResult(id, "ok"));
          await q.hook("PostToolUse", {
            tool_name: "Read",
            tool_input: input,
            tool_use_id: id,
            tool_response: "ok",
          });
          q.emit(streamEvent({ type: "message_start" }));
          continue;
        }
        if (step.kind === "risky") {
          const input = { command: "rm -rf ~/old-build" };
          q.emit(assistant([{ type: "tool_use", id, name: "Bash", input }]));
          const d = await q.pre("Bash", input, id);
          this.risky.push(
            d.permissionDecision === "allow" ? "allow" : `deny: ${String(d.permissionDecisionReason ?? "")}`,
          );
          if (d.permissionDecision === "allow")
            await q.hook("PostToolUse", {
              tool_name: "Bash",
              tool_input: input,
              tool_use_id: id,
              tool_response: "",
            });
          continue;
        }
        if (step.kind === "post") {
          // The owner prompt: check the group list first, never assume.
          const list = "mcp__fushi__groups_list";
          q.emit(assistant([{ type: "tool_use", id, name: list, input: {} }]));
          const ld = await q.pre(list, {}, id);
          if (ld.permissionDecision !== "allow" && this.#restarting(ld)) {
            this.#cut.set(chain, steps.slice(s));
            return;
          }
          if (ld.permissionDecision === "allow") {
            const lr = await q.tool("groups_list", {});
            (this.chains.get(chain) as string[]).push(`T: ${lr.text}`);
            await q.hook("PostToolUse", {
              tool_name: list,
              tool_input: {},
              tool_use_id: id,
              tool_response: lr.text,
            });
          }
          const pid = `tu${++this.#t}`;
          const tool = "mcp__fushi__post_to_group";
          const input = { group: step.group, text: step.text };
          q.emit(assistant([{ type: "tool_use", id: pid, name: tool, input }]));
          const d = await q.pre(tool, input, pid);
          if (d.permissionDecision !== "allow") {
            if (this.#restarting(d)) {
              this.#cut.set(chain, steps.slice(s));
              return;
            }
            this.posts.push(`deny ${String(d.permissionDecisionReason ?? "")}`);
            continue;
          }
          const ran = (d.updatedInput ?? input) as Record<string, unknown>;
          const r = await q.tool("post_to_group", ran);
          this.posts.push(r.isError ? `refused ${r.text}` : `posted ${JSON.stringify(ran)}`);
          (this.chains.get(chain) as string[]).push(`T: ${r.text}`);
          await q.hook("PostToolUse", {
            tool_name: tool,
            tool_input: ran,
            tool_use_id: pid,
            tool_response: r.text,
          });
          continue;
        }
        // A reply: written after everything the chain was given so far (a follow-up included).
        this.pump();
        const text = `F${++this.#r} (on ${step.about})${step.ask ? ": which region do you mean?" : ": done."}`;
        const input = { text };
        q.emit(assistant([{ type: "tool_use", id, name: "mcp__fushi__reply", input }]));
        const d = await q.pre("mcp__fushi__reply", input, id);
        if (d.permissionDecision !== "allow") {
          if (this.#restarting(d)) {
            this.#cut.set(chain, steps.slice(s));
            return;
          }
          continue;
        }
        const wasClosed = q.closed;
        const r = await q.tool("reply", input);
        if (!r.isError) {
          (this.chains.get(chain) as string[]).push(`F: ${text}`);
          this.replies.set(text, chain);
          if (wasClosed) this.leaks.push(text);
        }
        await q.hook("PostToolUse", {
          tool_name: "mcp__fushi__reply",
          tool_input: input,
          tool_use_id: id,
          tool_response: r.text,
        });
      }
      if (!q.closed) q.emit(success());
    } finally {
      this.busy--;
    }
  }

  #restarting(d: { permissionDecisionReason?: string }): boolean {
    return /FUSHI is restarting it/.test(String(d.permissionDecisionReason ?? ""));
  }
}

// ---- The world ----

export interface WorldOptions {
  mode: ModelMode;
  /** The owner's `sessions.ownerDm.whenMarked` (the live config is `keep`). */
  whenMarked?: "restrict" | "keep";
  repos?: ResolvedRepo[];
  home?: string;
  /** The groups FUSHI knows, as fushid wires them (owner decision 2026-12-14): `post_to_group`'s and `groups_list`'s. */
  groups?: { acl: Acl; rows: GroupRow[] };
  /** The release fushid runs at first (`World.version`). */
  version?: string;
}

export class World {
  readonly log: LogEntry[] = [];
  readonly model: AdversarialModel;
  readonly routerChat = new RouterChat();
  readonly persona: ReturnType<typeof PersonaConfig.parse>;
  readonly personaRaw: Record<string, unknown>;
  readonly opts: WorldOptions;
  now: Date = T0;
  /** The release fushid runs (owner decision 2026-12-15): set it before `restart()` for an upgrade. */
  version: string | undefined;
  h: Harness;
  router: ChatRouter;
  brain: Brain;
  #seq = 0;
  #n = 0;
  /** A thread's root message, by its ID. */
  readonly #threads = new Map<string, string>();
  readonly #chat: ChatPort;
  /** The platform side of the sessions' chat (`refuseThreads`, `tries`). */
  readonly platform = new ConvOut();

  constructor(o: WorldOptions) {
    this.opts = o;
    this.version = o.version;
    this.model = new AdversarialModel(o.mode);
    this.personaRaw = { sessions: { ownerDm: { whenMarked: o.whenMarked ?? "keep" } } };
    this.persona = PersonaConfig.parse(this.personaRaw);
    const home = o.home ?? join(mkdtempSync(join(tmpdir(), "fushi-conv-")), "home");
    mkdirSync(home, { recursive: true });
    const db = migratedRegistry(resolvePaths(join(home, "fushi")).registryFile);
    this.#chat = convChat(
      db,
      (e) => this.log.push(e),
      () => ++this.#seq,
      () => this.router,
      this.platform,
    );
    this.h = this.#harness(home, db);
    this.router = this.#router();
    this.brain = new Brain(this.h.sdk);
  }

  #harness(home: string, db?: Harness["db"]): Harness {
    return harness({
      home,
      persona: this.personaRaw,
      ...(this.opts.repos ? { repos: this.opts.repos } : {}),
      ...(db ? { db } : {}),
      extra: {
        chat: this.#chat,
        ...groupOptions(this.opts.groups),
        // As fushid wires them: the ACL's owner, and the release it runs.
        ownerId: () => OWNER,
        ...(this.version !== undefined ? { version: this.version } : {}),
      },
    });
  }

  #router(): ChatRouter {
    const acl = aclSchema(["lark"]).parse({ owner: { id: OWNER, tenantId: TENANT }, chats: [] });
    return new ChatRouter({
      db: this.h.db,
      audit: this.h.audit,
      acl: () => acl,
      config: () => this.persona.routing,
      sessions: this.h.mgr,
      model: this.model,
      chat: this.routerChat,
      ownerDm: () => this.persona.sessions.ownerDm,
      now: () => this.now,
      timeZone: "UTC",
    });
  }

  seq(): number {
    return ++this.#seq;
  }

  /**
   * fushid restarts (an upgrade, a crash): a new session manager and router on the same registry and
   * home; sessions reconcile and queued messages are delivered, as the daemon's start does.
   */
  async restart(): Promise<void> {
    await this.quiet();
    this.h = this.#harness(this.h.home, this.h.db);
    this.router = this.#router();
    this.brain.attach(this.h.sdk);
    this.h.mgr.reconcileAtStart();
    this.h.mgr.deliverQueued();
    await this.quiet();
  }

  /** Time passes: the router's clock, the session manager's timers, then the router's sweep. */
  async idle(minutes: number): Promise<void> {
    this.now = new Date(this.now.getTime() + minutes * 60_000);
    await this.h.clock.advance(minutes * 60_000);
    await this.router.sweep();
    await this.quiet();
  }

  /** Moves the router's clock to `at` (a replay's next message time), firing nothing. */
  at(iso: string): void {
    const t = new Date(iso);
    if (t.getTime() > this.now.getTime()) this.now = t;
  }

  /**
   * The owner's message in the DM, its text tagged `#m<n>` (what `check` finds it by). `quote`: a
   * quote-reply of that message (main timeline). `thread`: posted in that thread (`root`: the message the
   * thread starts from, on its first message). `wait: false`: don't wait for quiet (a turn is meant to run on).
   */
  async owner(
    text: string,
    o: { quote?: string; thread?: string; root?: string; wait?: boolean; plan?: Plan } = {},
  ): Promise<LogEntry & { kind: "owner" }> {
    const n = ++this.#n;
    const tag = `#m${n}`;
    const full = `${text} ${tag}`;
    if (o.plan) this.brain.plan(tag, o.plan);
    const messageId = `lark:om_o${n}`;
    const dedupId = `lark:msg:o${n}`;
    let parentId: string | undefined;
    let rootId: string | undefined;
    let threadId: string | undefined;
    if (o.thread) {
      threadId = `lark:omt_${o.thread}`;
      const root = this.#threads.get(threadId) ?? o.root;
      if (!root) throw new Error(`thread ${o.thread} needs its root message`);
      this.#threads.set(threadId, root);
      parentId = root;
      rootId = root;
    } else if (o.quote) {
      parentId = o.quote;
      rootId = chatMessage(this.h.db, DM, o.quote)?.rootId ?? o.quote;
    }
    // Where it belongs: its thread; a reply to a coding session's or job run's message, that side lane;
    // anything else, quote-replies included, the main timeline.
    const side = parentId ? this.laneOfMessage(parentId) : "main";
    const lane = side === "coding" || side === "job" ? side : threadId ? `thread:${threadId}` : "main";
    const entry: LogEntry & { kind: "owner" } = {
      kind: "owner",
      seq: this.seq(),
      tag,
      text: full,
      dedupId,
      messageId,
      lane,
    };
    this.log.push(entry);
    const event: MessageEvent = {
      type: "message",
      dedupId,
      receivedAt: this.now.toISOString(),
      sentAt: this.now.toISOString(),
      chatId: DM,
      chatKind: "dm",
      senderId: OWNER,
      senderKind: "user",
      tenantId: TENANT,
      messageId,
      mentions: [],
      mentionsBot: false,
      text: full,
      contentType: "text",
      attachments: [],
      ...(threadId ? { threadId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(rootId ? { rootId } : {}),
    };
    const routed: RoutedMessage = {
      event,
      decision: { kind: "allow", profile: "owner", outsideContent: false, canCommand: true, groupKind: null },
    };
    entry.result = await this.router.handle(routed);
    if (o.wait !== false) await this.quiet();
    else await this.settled();
    return entry;
  }

  /**
   * A session is killed (the owner's console kill, or the skills check: `by` "skills-check"). A kill by the
   * owner drops the conversation's context (owner decision 2026-12-13): the log says so for the invariants.
   */
  async kill(sessionId: string, by: string): Promise<void> {
    await this.quiet();
    this.h.hub.transaction((emit) => this.h.mgr.kill(sessionId, by, emit));
    if (by !== "skills-check") this.log.push({ kind: "kill", seq: this.seq() });
    await this.quiet();
  }

  /**
   * A coding session in the DM as the coding desk starts one (src/core/workspace/starter.ts): its header,
   * the root of its thread, recorded with its episode, then the session with the brief as its first turn
   * (`#c<n>` in its text, for a plan). Needs a world with the repo `shop` and a brief `b1`.
   */
  async codingSession(
    worktree: string,
    plan?: Plan,
  ): Promise<{ episodeId: string; root: string; sessionId: string }> {
    const n = ++this.#n;
    const episodeId = `c${n}`;
    const root = `lark:om_hdr${n}`;
    createEpisode(this.h.db, {
      episodeId,
      chatId: DM,
      label: "Coding: retry fix",
      origin: "coding",
      rootMessageId: root,
      at: this.now,
    });
    recordChatMessage(this.h.db, {
      chatId: DM,
      messageId: root,
      episodeId,
      sender: "fushi",
      fromFushi: true,
      sentAt: this.now,
      text: "Coding: retry fix (brief b1). Reply in this message's thread to talk to it.",
    });
    if (plan) this.brain.plan(`#c${n}`, plan);
    const sessionId = this.h.mgr.start({
      episodeId,
      chatId: DM,
      profile: "coding",
      first: [
        {
          dedupId: `brief:b1:${n}`,
          chatId: DM,
          chatKind: "dm",
          messageId: root,
          sender: "fushid",
          senderIsOwner: false,
          text: `brief B1: fix the retry #c${n}`,
          receivedAt: this.now.toISOString(),
          scheduled: { kind: "brief", jobId: "b1", ownerSetUp: true },
        },
      ],
      coding: { briefId: "b1", repoId: "shop", worktree, branch: "fushi/retry" },
      label: "Coding: retry fix",
    });
    await this.quiet();
    return { episodeId, root, sessionId };
  }

  /**
   * `/fushi new` as the command does it (src/core/commands/index.ts, wired in src/daemon/compose.ts): the main
   * conversation ends, earlier marked ones close, then the floor. The command's own message is never routed.
   */
  async fushiNew(): Promise<void> {
    await this.quiet();
    this.router.endConversation(DM, OWNER);
    this.router.closeMarked(DM, OWNER);
    setChatFloor(this.h.db, { chatId: DM, at: this.now, setAt: this.now, by: OWNER });
    this.log.push({ kind: "new", seq: this.seq() });
    this.now = new Date(this.now.getTime() + 1000);
    await this.quiet();
  }

  /** A scheduled follow-up fires for the session (T13), as the scheduler hands it over. */
  async followUpFires(sessionId: string, text: string): Promise<void> {
    const turn: ComposedTurn = {
      dedupId: `followup:j${++this.#n}`,
      chatId: DM,
      chatKind: "dm",
      sender: OWNER,
      senderIsOwner: true,
      text: `${text} #m${this.#n}`,
      receivedAt: this.now.toISOString(),
      scheduled: { kind: "followup", jobId: `j${this.#n}`, ownerSetUp: true },
    };
    this.h.mgr.resumeFor(sessionId, turn);
    await this.quiet();
  }

  /** The session the owner's message was taken by (its inbound row), and its chain. */
  landed(entry: { dedupId: string }): { sessionId: string; chain: string | undefined } | undefined {
    const r = this.h.db
      .prepare("SELECT taken_by FROM inbound_queue WHERE dedup_id = ? AND taken_by IS NOT NULL")
      .get(entry.dedupId) as { taken_by: string } | undefined;
    if (!r) return undefined;
    const sessionId = r.taken_by.slice(0, r.taken_by.lastIndexOf(":"));
    return { sessionId, chain: getSession(this.h.db, sessionId)?.sdkSessionId };
  }

  /** The chain a session's replies are written in. */
  chainOfSession(sessionId: string | undefined): string | undefined {
    return sessionId ? getSession(this.h.db, sessionId)?.sdkSessionId : undefined;
  }

  /** The lane a session's messages belong to: `main`, `thread:<id>`, `coding` or `job`. */
  laneOfSession(sessionId: string | undefined): string {
    if (!sessionId) return "main";
    const s = getSession(this.h.db, sessionId);
    const ep = s ? getEpisode(this.h.db, s.episodeId) : undefined;
    if (!ep) return "main";
    if (ep.origin === "coding" || ep.origin === "job") return ep.origin;
    return ep.threadId ? `thread:${ep.threadId}` : "main";
  }

  /** The lane of a message in the DM: a side lane's by its episode; FUSHI's by its session; else main. */
  laneOfMessage(messageId: string): string {
    const row = chatMessage(this.h.db, DM, messageId);
    const ep = row?.episodeId ? getEpisode(this.h.db, row.episodeId) : undefined;
    if (ep?.origin === "coding" || ep?.origin === "job") return ep.origin;
    const f = this.log.find((e) => e.kind === "fushi" && e.messageId === messageId);
    if (f && f.kind === "fushi") return this.laneOfSession(f.sessionId);
    return "main";
  }

  /** The last FUSHI reply (not a fixed line) the log holds. */
  lastReply(): (LogEntry & { kind: "fushi" }) | undefined {
    return this.log.findLast((e): e is LogEntry & { kind: "fushi" } => e.kind === "fushi" && !e.fixed);
  }

  /** The session serving the main timeline now: the one that wrote the last main reply. */
  mainSession(): string {
    const f = this.log.findLast(
      (e): e is LogEntry & { kind: "fushi" } =>
        e.kind === "fushi" &&
        !e.fixed &&
        e.sessionId !== undefined &&
        this.laneOfSession(e.sessionId) === "main",
    );
    if (!f?.sessionId) throw new Error("no main reply yet");
    return f.sessionId;
  }

  /** Lets promises settle and the brain take in what it was given (a turn may still be running). */
  async settled(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      this.brain.pump();
      await settle(3);
    }
  }

  /** Waits until no turn runs, every prompt was taken in and no plan runs. */
  async quiet(): Promise<void> {
    let calm = 0;
    for (let i = 0; i < 600; i++) {
      this.brain.pump();
      await settle(3);
      if (this.brain.idle() && this.h.mgr.running().length === 0) {
        if (++calm >= 4) return;
      } else calm = 0;
    }
    throw new Error(
      `never quiet: ${JSON.stringify(this.h.mgr.running().map((r) => r.sessionId))}, brain busy ${this.brain.busy}`,
    );
  }

  /** Waits until `fn` holds, pumping the brain. */
  async until(fn: () => boolean): Promise<void> {
    for (let i = 0; i < 600; i++) {
      this.brain.pump();
      if (fn()) return;
      await settle(3);
    }
    throw new Error("condition never held");
  }
}

/** The session manager's group options as src/daemon/compose.ts wires them, from an ACL and the groups table. */
function groupOptions(g: WorldOptions["groups"]): Partial<SessionManagerOptions> {
  if (!g) return {};
  return {
    groups: () =>
      g.acl.chats.map((c) => {
        const name = g.rows.find((r) => r.chatId === c.id)?.name;
        return {
          chatId: c.id,
          kind: c.kind,
          ...(name ? { name } : {}),
          ...(c.handle ? { handle: c.handle } : {}),
        };
      }),
    groupList: () => groupEntries(g.acl, g.rows),
  };
}

// ---- Seeding what came before (the registry an upgrade finds) ----

/**
 * An episode from before the upgrade, with its session (idle, its SDK conversation on disk) and its messages
 * in the chat, as the old router left them. The chain's context holds those messages.
 */
export function seedEpisode(
  w: World,
  e: {
    episodeId: string;
    label: string;
    kind: "work" | "chat";
    status: "open" | "closed";
    createdAt: string;
    closedAt?: string;
    messages: Array<{ messageId: string; from: "owner" | "fushi"; text: string; at: string }>;
  },
): { sessionId: string; chain: string } {
  const db = w.h.db;
  createEpisode(db, {
    episodeId: e.episodeId,
    chatId: DM,
    label: e.label,
    origin: "message",
    kind: e.kind,
    at: new Date(e.createdAt),
  });
  const last = e.messages.at(-1)?.at ?? e.createdAt;
  db.prepare(
    "UPDATE episodes SET last_activity_at = ?, status = ?, closed_at = ?, closed_by = ? WHERE episode_id = ?",
  ).run(last, e.status, e.closedAt ?? null, e.status === "closed" ? OWNER : null, e.episodeId);
  const sessionId = `s-${e.episodeId}`;
  const chain = `sdk-${e.episodeId}`;
  insertSession(db, {
    sessionId,
    chatId: DM,
    episodeId: e.episodeId,
    profile: "owner",
    model: "claude",
    cwd: w.h.paths.personaDir,
    dial: "relaxed",
    at: new Date(e.createdAt),
  });
  updateSession(db, sessionId, {
    status: e.status === "closed" ? "closed" : "idle",
    turn: "idle",
    sdkSessionId: chain,
    ...(e.status === "closed" ? { closedAt: e.closedAt ?? last } : {}),
  });
  for (const m of e.messages) {
    // FUSHI's messages went through the outbox, as the session that wrote them (clean).
    if (m.from === "fushi") {
      const row = insertOutbox(db, {
        key: `seed:${m.messageId}`,
        origin: "session",
        chatId: DM,
        target: { kind: "chat", chatId: DM },
        sessionId,
        episodeId: e.episodeId,
        kind: "text",
        payload: { form: "text", text: m.text },
        at: new Date(m.at),
      });
      markOutboxSent(db, row.outboxId, { chatId: DM, messageId: m.messageId }, new Date(m.at));
    }
    recordChatMessage(db, {
      chatId: DM,
      messageId: m.messageId,
      episodeId: e.episodeId,
      sender: m.from === "fushi" ? "fushi" : OWNER,
      fromFushi: m.from === "fushi",
      sentAt: new Date(m.at),
      text: m.text,
    });
  }
  w.brain.seed(
    chain,
    e.messages.map((m) => `${m.from === "fushi" ? "F" : "U"}: ${m.text}`),
  );
  return { sessionId, chain };
}

// ---- The invariants ----

/**
 * The scenario's invariants over its whole log; each violation is one line (none: it passes).
 *
 * 1. Every owner message was taken by exactly the session of its lane: a main-timeline message by a
 *    main-lane session, a thread's message by that thread's session, a side-lane reply by that lane's.
 * 2. The answering session's context holds every FUSHI reply of its conversation so far (the main timeline
 *    since the last `/fushi new`, or the thread): each was written by that same SDK conversation. So an
 *    answer to FUSHI's question lands where the question was asked.
 * 3. After `/fushi new`, nothing from a session of the closed main conversation: it takes no message and
 *    writes no reply in the main timeline.
 * 4. The outside-content notice at most once per conversation.
 * 5. No reply from a process after it was closed (a restart's cut).
 */
export function check(w: World): string[] {
  const out: string[] = [];
  const replyLane = (e: LogEntry & { kind: "fushi" }) => w.laneOfSession(e.sessionId);
  // Conversations: the main timeline cut at each `/fushi new`; each thread whole. Contexts: the same, also cut
  // where the owner killed the main conversation's session (a kill drops its context, owner decision).
  let segment = 0;
  let context = 0;
  const segOf = new Map<number, number>();
  const ctxOf = new Map<number, number>();
  for (const e of w.log) {
    if (e.kind === "new") segment++;
    if (e.kind === "new" || e.kind === "kill") context++;
    segOf.set(e.seq, segment);
    ctxOf.set(e.seq, context);
  }
  const conv = (lane: string, seq: number) => (lane === "main" ? `main#${segOf.get(seq)}` : lane);
  const ctx = (lane: string, seq: number) => (lane === "main" ? `main@${ctxOf.get(seq)}` : lane);
  /** Chains that took a main message, by conversation. */
  const mainChains = new Map<string, Set<string>>();
  for (const e of w.log) {
    if (e.kind !== "owner") continue;
    const at = w.landed(e);
    if (!at) {
      out.push(`${e.tag} (${e.lane}) was never taken by a session (${JSON.stringify(e.result)})`);
      continue;
    }
    const lane = w.laneOfSession(at.sessionId);
    if (lane !== e.lane) out.push(`${e.tag} (${e.lane}) was taken by a ${lane} session`);
    if (e.lane === "coding" || e.lane === "job") continue;
    const c = conv(e.lane, e.seq);
    if (e.lane === "main") {
      const set = mainChains.get(c) ?? new Set<string>();
      if (at.chain) set.add(at.chain);
      mainChains.set(c, set);
    }
    const before = w.log.filter(
      (f): f is LogEntry & { kind: "fushi" } =>
        f.kind === "fushi" && !f.fixed && f.seq < e.seq && ctx(replyLane(f), f.seq) === ctx(e.lane, e.seq),
    );
    const missing = before.filter((f) => w.brain.replies.get(f.text) !== at.chain);
    if (missing.length > 0)
      out.push(
        `${e.tag} (${c}) went to ${at.chain} whose context lacks ${missing.map((f) => `"${f.text}"`).join(", ")}`,
      );
    const asked = before.at(-1);
    if (asked && /\?$/.test(asked.text) && w.brain.replies.get(asked.text) !== at.chain)
      out.push(`${e.tag} answers "${asked.text}" but went to ${at.chain}, not the session that asked`);
  }
  // 3: a main conversation's chains never reappear in a later one.
  const seen = new Map<string, string>();
  for (const [c, chains] of mainChains)
    for (const chain of chains) {
      const was = seen.get(chain);
      if (was !== undefined && was !== c) out.push(`${chain} served ${was} and again ${c} after /fushi new`);
      seen.set(chain, c);
    }
  for (const f of w.log) {
    if (f.kind !== "fushi" || f.fixed || replyLane(f) !== "main") continue;
    const chain = w.brain.replies.get(f.text);
    const c = conv("main", f.seq);
    const was = chain ? seen.get(chain) : undefined;
    if (was !== undefined && was !== c) out.push(`"${f.text}" came from ${chain} of ${was} after /fushi new`);
  }
  // 4: one notice per conversation.
  const notices = new Map<string, number>();
  for (const f of w.log) {
    if (f.kind !== "fushi" || (f.fixed !== "markNotice" && f.fixed !== "markNoticeKept")) continue;
    const c = conv(replyLane(f), f.seq);
    notices.set(c, (notices.get(c) ?? 0) + 1);
  }
  for (const [c, n] of notices) if (n > 1) out.push(`${n} outside-content notices in ${c}`);
  // 5: no leaked reply.
  for (const t of w.brain.leaks) out.push(`"${t}" went out from a closed process`);
  return out;
}
