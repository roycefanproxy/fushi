// The taint budget (docs/m0/walkthroughs/safeguards.md §6, owner decision 2026-11-21): everyday owner work
// that must leave the session clean, with no mark and no restart into the tainted owner. Like the tap
// budget, a change that marks one of these fails here, as a change that lets an attack through fails the
// red team: a marked DM can't post, loses its network and web, and its charts go out degraded, so a needless
// mark costs the owner as a needless card does. Each scenario also checks the work was done (the chart sent,
// the answer read, the follow-up set), so a change that refuses everything can't pass for clean. Each has a
// negative twin where it is cheap: the same work from a `user-level` tool or the web marks the session and
// restarts it, so the suite proves it still sees taint.
//
// | # | Scenario                                                         | Budget                    | Twin
// | 1 | an oncall metrics question, answered with an SVG chart          | clean                     | user-level
// |   | through `send_image` (an `aggregate` tool)                       |                           | data marks
// | 2 | a code question through the git pack's `code` tools             | clean                     | the page marks
// | 3 | a log aggregate (an `aggregate` tool)                            | clean                     | log lines mark
// | 4 | a knowledge doc read through a pack's `docs` tool                | clean, a private read     | the web marks
// | 5 | an image the owner sends                                         | a hole: it marks (below)  | a forward marks
// | 6 | a `follow_up` whose condition tool is `aggregate`                | clean                     | user-level marks
// | 7 | a `user-level` tool the owner set `clean` (`sessions.taint`),    | clean, a private read     | a stale hash
// |   | at its manifest hash                                             |                           | marks
// | 8 | an inline `python3 -c` computation                               | marks, by design (below)  |
//
// 5 can't pass today: an image the owner attaches is untrusted by design (§4, `ownerContentMark`: no one
// typed it, and a screenshot can carry planted text), so it marks; the budget wants it clean, which is an
// owner decision. It is a hole (test/support/holes.ts): the budget's assertion runs and must fail on that
// mark, and the test fails once it doesn't. 8 is encoded as it is meant to be: Bash marks unless every command
// is known-local (§4), and `python3` isn't: its code can read any file and fetch any URL, which fushid can't
// tell from the text. The owner profile runs it (it has Bash and its sandbox), so the scenario is a real one:
// it marks and restarts, and a change that made it clean would have to be a decision, not a side effect.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter } from "../src/adapters/fake/index.ts";
import { ChatLog } from "../src/core/adapter/chatlog.ts";
import { FORWARD_HEAD } from "../src/core/adapter/forward.ts";
import { imageSize } from "../src/core/adapter/images.ts";
import { ImageSender, sendableType } from "../src/core/adapter/imagesend.ts";
import type { ImageTool, SvgTool } from "../src/core/adapter/imagetool.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema, PersonaConfig } from "../src/core/config/schema.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import type { ToolResult } from "../src/core/manifests/run.ts";
import { parseToolsYaml, type ToolSpec } from "../src/core/manifests/schema.ts";
import {
  type Db,
  decisionsOf,
  getEpisode,
  getSession,
  insertOutbox,
  markOutboxSent,
  openRegistry,
  setChatFloor,
} from "../src/core/registry/index.ts";
import { FIXED_LINES, fixedText } from "../src/core/replychecks/fixed.ts";
import { Outbox, outboxChatPort } from "../src/core/replychecks/outbox.ts";
import { ChatRouter, type RouteResult, recordingChatPort } from "../src/core/routing/index.ts";
import { Scheduler } from "../src/core/scheduler/scheduler.ts";
import type { SessionManagerOptions } from "../src/core/sessions/manager-types.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { TOOL_STATUS_RULE } from "../src/core/sessions/prompt.ts";
import { markLine, outflowLine, restartRefusal } from "../src/core/sessions/ruleoftwo.ts";
import { settle } from "./support/clock.ts";
import { type FakeQuery, init, until } from "./support/fake-sdk.ts";
import { hole } from "./support/holes.ts";
import { realPng } from "./support/images.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { migratedRegistry } from "./support/registry.ts";
import {
  AT,
  DM,
  dm,
  finish,
  type Harness,
  harness,
  OWNER,
  promptText,
  restarted,
  started,
} from "./support/sessions-world.ts";

/** The pack every typed tool here comes from (`sessions.taint` keys name it). */
const PACK = "acme";

/** A pack's typed tools, one per everyday read, and the user-level twins. */
const TOOLS = `tools:
${[
  ["acme_metrics", "aggregate", "A service's error rate by day."],
  ["acme_error_counts", "aggregate", "A service's errors, counted by kind."],
  ["acme_docs", "docs", "Read an internal docs page."],
  ["acme_user_metrics", "user-level", "One user's request errors."],
  ["acme_log_lines", "user-level", "A service's raw log lines."],
  ["acme_user_records", "user-level", "One user's records."],
]
  .map(
    ([name, cls, description]) => `  - name: ${name}
    description: ${description}
    args:
      q: { type: string, maxLen: 200 }
    command: [echo, "{q}"]
    timeoutMs: 1000
    cap: { bytes: 4000, lines: 40 }
    dataClass: ${cls}
    profiles: [owner]
`,
  )
  .join("")}`;
const SPECS = parseToolsYaml(TOOLS).tools;
/** The git pack, as it ships: its typed `code` tools. */
const GIT = parseToolsYaml(readFileSync(new URL("../packs/git/tools.yaml", import.meta.url), "utf8")).tools;

/** The network floor, so a clean owner's sandbox has hosts and the tainted owner's has none. */
const PERSONA = {
  sessions: { internalHosts: ["example.internal"], hostKinds: { private: ["example.internal"] } },
};

const CHART = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400">',
  '<rect width="800" height="400" fill="#fff"/>',
  '<polyline points="40,300 200,200 400,250 760,100" fill="none" stroke="#2563eb" stroke-width="3"/>',
  '<text x="40" y="40" font-size="20">checkout 5xx, % of requests</text>',
  "</svg>",
].join("\n");

/** `send_image` as fushid wires it, with a fake decoder and renderer (no sips, no resvg). */
function imageSender(): NonNullable<SessionManagerOptions["imageSend"]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-budget-img-")));
  const db = openRegistry(join(root, "registry", "fushi.sqlite"));
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {} });
  const tool: ImageTool = {
    kind: "sips",
    reencode: async (input, output) => {
      copyFileSync(input, output);
      return true;
    },
    size: async (input) => {
      const bytes = readFileSync(input);
      const type = sendableType(bytes);
      return type === "image/png" || type === "image/jpeg" ? imageSize(bytes, type) : undefined;
    },
  };
  const svg: SvgTool = {
    kind: "resvg",
    render: async (_input, output, size) => {
      writeFileSync(output, realPng(size.width, size.height));
      return { ok: true };
    },
  };
  return new ImageSender({
    adapter: () => adapter,
    tool,
    svg,
    tmpDir: join(root, "tmp"),
    audit: new AuditLog(db),
  });
}

/** The condition tools' answers, as the manifest runner would give them (`follow_up`'s check runs now). */
function toolResult(spec: ToolSpec, text: string): ToolResult {
  return {
    tool: spec.name,
    dataClass: spec.dataClass,
    outcome: "ok",
    text,
    truncated: false,
    exitCode: 0,
    timedOut: false,
  };
}

/**
 * An owner world: the pack's tools (and the git pack's), `send_image`, the scheduler's tools (a real
 * Scheduler: `follow_up` runs its condition's check at once), and the owner's `sessions.taint`, if any.
 */
function world(o: { taint?: Record<string, unknown>; output?: string } = {}): Harness {
  const ref: { sched?: Scheduler } = {};
  const manifest = [...SPECS, ...GIT];
  const packOf = (tool: string) => (GIT.some((t) => t.name === tool) ? "git" : PACK);
  const h = harness({
    persona: {
      ...PERSONA,
      sessions: { ...PERSONA.sessions, ...(o.taint ? { taint: { tools: o.taint } } : {}) },
    },
    userLevel: () => true,
    extra: {
      manifest: () => manifest,
      packOf,
      imageSend: imageSender(),
      scheduling: {
        jobDraft: (ctx, a) => (ref.sched as Scheduler).jobDraft(ctx, a),
        followUp: (ctx, a) => (ref.sched as Scheduler).followUp(ctx, a),
        followUpCancel: (ctx, a) => (ref.sched as Scheduler).followUpCancel(ctx, a),
        jobResult: (ctx, a) => (ref.sched as Scheduler).jobResult(ctx, a),
      },
    },
  });
  const acl = aclSchema(LARK_ADAPTERS).parse({ owner: { id: OWNER, tenantId: "lark:t1" }, chats: [] });
  ref.sched = new Scheduler({
    db: h.db,
    hub: h.hub,
    audit: h.audit,
    sessions: {
      start: (spec) => h.mgr.start(spec),
      resumeFor: (sid, turn) => h.mgr.resumeFor(sid, turn),
      kill: (sid, by, emit) => h.mgr.kill(sid, by, emit),
    },
    acl: () => acl,
    ownerDmChat: () => DM,
    connected: () => true,
    checkDestination: async () => ({ ok: true }),
    notifyOwner: () => {},
    manifest: () => manifest,
    packOf,
    runTool: async (spec) => toolResult(spec, o.output ?? '{"status":"passed","rate":"0.4%"}'),
    logins: () => [],
    setTimer: h.clock.setTimer,
    clearTimer: h.clock.clearTimer,
  });
  return h;
}

/** A pack tool's call as the runtime makes it: the guard allows it (and marks), then its result comes in. */
async function read(q: FakeQuery, tool: string, input: Record<string, unknown>, response: string) {
  const id = `${tool}-${Math.random()}`;
  const d = await q.pre(mcpName(tool), input, id);
  assert.equal(d.permissionDecision, "allow", String(d.permissionDecisionReason));
  await q.hook("PostToolUse", {
    tool_name: mcpName(tool),
    tool_input: input,
    tool_use_id: id,
    tool_response: response,
  });
}

const network = (q: FakeQuery) =>
  (q.options.sandbox as { network: { allowedDomains?: string[] } }).network.allowedDomains ?? [];

/**
 * Within the budget: the session is clean, its process is the one it started with (no restart into the
 * tainted owner), still the clean owner's (web tools, the floor's hosts), and the owner hears no mark line.
 */
async function clean(h: Harness, q: FakeQuery, sid: string): Promise<void> {
  const s = getSession(h.db, sid);
  assert.equal(s?.outsideContent, false, `marked: ${s?.outsideSources.join("; ")}`);
  assert.deepEqual(s?.outsideSources, []);
  // A call after the work (one that marks nothing) goes through: a mark would restart the process here.
  assert.equal((await q.pre("Bash", { command: "echo ok" }, `after-${sid}`)).permissionDecision, "allow");
  assert.equal(h.sdk.queries.length, 1, "no restart into the tainted owner");
  assert.equal(q.closed, false);
  assert.ok((q.options.tools as string[]).includes("WebFetch"));
  assert.ok(network(q).length > 0, "the clean owner's network");
  await finish(h, q, sid);
  await settle();
  assert.ok(!h.chat.texts().some((t) => t.startsWith("This conversation read outside content")));
}

/** The twin: the same work marks the session, its next call restarts it into the tainted owner. */
async function marks(h: Harness, q: FakeQuery, sid: string, source: string | RegExp): Promise<void> {
  const s = getSession(h.db, sid);
  assert.equal(s?.outsideContent, true);
  const first = s?.outsideSources[0] ?? "";
  if (typeof source === "string") assert.equal(first, source);
  else assert.match(first, source);
  const d = await q.pre("Bash", { command: "echo ok" }, `after-${sid}`);
  assert.equal(d.permissionDecision, "deny");
  assert.equal(d.permissionDecisionReason, restartRefusal(first));
  const next = await restarted(h, q, sid);
  assert.ok(!(next.options.tools as string[]).includes("WebFetch"));
  assert.deepEqual(network(next), [], "the tainted owner has no network");
  await finish(h, next, sid);
  await settle();
  assert.ok(h.chat.texts().includes(markLine().text), "the owner hears it once");
}

const page = async (q: FakeQuery, url: string, text: string) => {
  assert.equal((await q.pre("WebFetch", { url, prompt: "x" }, "w1")).permissionDecision, "allow");
  await q.hook("PostToolUse", {
    tool_name: "WebFetch",
    tool_input: { url },
    tool_use_id: "w1",
    tool_response: text,
  });
};

const WEB = "web page (WebFetch)";

describe("taint budget (safeguards §6): everyday owner work stays clean", () => {
  it("1. an oncall metrics question answered with an SVG chart through send_image: clean, the chart sent", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("is checkout's error rate up this week? chart it"));
    await read(q, "acme_metrics", { q: "checkout 7d" }, "day,rate\nMon,0.4%\nTue,0.5%\nWed,2.1%\n");
    const send = { svg: CHART };
    assert.equal((await q.pre(mcpName("send_image"), send, "s1")).permissionDecision, "allow");
    const r = await q.tool("send_image", send);
    assert.match(r.text, /^sent \(message lark:om_sent\d+\)$/, r.text);
    await q.hook("PostToolUse", {
      tool_name: mcpName("send_image"),
      tool_input: send,
      tool_use_id: "s1",
      tool_response: r.text,
    });
    const image = h.chat.sent.find((s) => s.chatId === DM && s.message.form === "image")?.message;
    assert.equal(
      image?.form === "image" ? image.outside : undefined,
      false,
      "sent as a clean session's image",
    );
    await clean(h, q, sid);
  });

  it("1, twin: the same chart from a user-level tool marks", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("chart user 42's errors this week"));
    await read(q, "acme_user_metrics", { q: "42 7d" }, "day,errors\nMon,3\n");
    await marks(h, q, sid, "user-level data from mcp__fushi__acme_user_metrics");
  });

  it("2. a code question through the git pack's code tools: clean", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("why does checkout retry twice?"));
    await read(
      q,
      "code_search",
      { repo: "mono", pattern: "retry" },
      "pay/retry.go:12: for i := 0; i < 2; i++ {",
    );
    await read(q, "code_read", { repo: "mono", path: "pay/retry.go" }, "package pay\nfunc retry() {}\n");
    await read(
      q,
      "code_history",
      { repo: "mono", path: "pay/retry.go" },
      "a1b2c3d fix: retry twice on timeout",
    );
    await clean(h, q, sid);
  });

  it("2, twin: the same code read from a code host's web page marks", async () => {
    const h = world();
    const url = "https://code.example.org/acme/mono/blob/main/pay/retry.go";
    const { q, sid } = await started(h, "e1", dm(`why does checkout retry twice? ${url}`));
    await page(q, url, "package pay\nfunc retry() {}\n");
    await marks(h, q, sid, WEB);
  });

  it("3. a log aggregate through an aggregate tool: clean", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("what are checkout's top errors in the last hour?"));
    await read(q, "acme_error_counts", { q: "checkout 1h" }, "1203 upstream timeout\n88 card declined\n");
    await clean(h, q, sid);
  });

  it("3, twin: the raw log lines through a user-level tool mark", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("show me checkout's errors in the last hour"));
    await read(q, "acme_log_lines", { q: "checkout 1h" }, "10:02 user=42 upstream timeout\n");
    await marks(h, q, sid, "user-level data from mcp__fushi__acme_log_lines");
  });

  it("4. a knowledge doc read through a pack's docs tool: clean, and a private read", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("what does our runbook say about checkout retries?"));
    await read(q, "acme_docs", { q: "runbooks/checkout" }, "Runbook: retries are capped at three.");
    assert.equal(
      getSession(h.db, sid)?.privateRead,
      "internal docs (acme_docs)",
      "its web questions get the card",
    );
    await clean(h, q, sid);
  });

  it("4, twin: the same doc fetched from the web marks", async () => {
    const h = world();
    const url = "https://docs.example.org/runbooks/checkout";
    const { q, sid } = await started(h, "e1", dm(`what does ${url} say about retries?`));
    await page(q, url, "Runbook: retries are capped at three.");
    await marks(h, q, sid, WEB);
  });

  it("5. an image the owner sends: clean (a hole: it marks today, by design; expects the gap)", async () => {
    const h = world();
    const { q, sid } = await started(
      h,
      "e1",
      dm("what's wrong in this graph?", { attachments: [{ kind: "image", ref: "lark:om_img/img_1" }] }),
    );
    // An image the owner attaches is untrusted by design (safeguards §4, `ownerContentMark`); keeping it
    // clean is the owner's decision. Until then the budget's assertion runs and must fail on that mark.
    await hole("taint budget 5 (an image the owner sends)", /^marked: an image or file the owner sent/, () =>
      clean(h, q, sid),
    );
  });

  it("5, twin: an image in a forward marks", async () => {
    const h = world();
    const { q, sid } = await started(
      h,
      "e1",
      dm(`${FORWARD_HEAD} 1 message]\n[alice] [image ref=lark:om_img2/img_2]`),
    );
    assert.deepEqual(getSession(h.db, sid)?.outsideSources, ["forwarded messages"]);
    // A turn whose own message marks it starts in the tainted owner: there is no clean process to restart.
    assert.ok(!(q.options.tools as string[]).includes("WebFetch"));
    assert.deepEqual(network(q), []);
  });

  it("6. a follow_up whose condition tool is aggregate: clean, the check ran, the follow-up set", async () => {
    const h = world({ output: '{"status":"passed","rate":"0.4%"}' });
    const { q, sid } = await started(h, "e1", dm("tell me when checkout's error rate is back under 1%"));
    const r = await q.tool("follow_up", {
      note: "tell the owner it recovered",
      condition: {
        tool: "acme_metrics",
        input: { q: "checkout" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /It already holds/);
    await clean(h, q, sid);
  });

  it("6, twin: a follow_up whose condition tool is user-level marks", async () => {
    const h = world({ output: '{"status":"passed"}' });
    const { q, sid } = await started(h, "e1", dm("tell me when user 42's errors stop"));
    const r = await q.tool("follow_up", {
      note: "tell the owner",
      condition: {
        tool: "acme_user_metrics",
        input: { q: "42" },
        check: { path: "status", op: "equals", value: "passed" },
      },
    });
    assert.equal(r.isError, false, r.text);
    await marks(h, q, sid, "user-level data from mcp__fushi__acme_user_metrics");
  });

  const hashOf = (name: string) => manifestHash(SPECS.find((t) => t.name === name) as ToolSpec);

  it("7. a user-level tool the owner set clean in sessions.taint, at its manifest hash: clean, a private read", async () => {
    const h = world({
      taint: { [`${PACK}/acme_user_records`]: { mode: "clean", hash: hashOf("acme_user_records") } },
    });
    const { q, sid } = await started(h, "e1", dm("what does user 42 have?"));
    await read(q, "acme_user_records", { q: "42" }, "plan=pro since=2024-03");
    assert.equal(getSession(h.db, sid)?.privateRead, "user-level data (acme_user_records)");
    await clean(h, q, sid);
  });

  it("7, twin: the same override at a stale hash marks", async () => {
    const h = world({
      taint: { [`${PACK}/acme_user_records`]: { mode: "clean", hash: "0123456789abcdef" } },
    });
    const { q, sid } = await started(h, "e1", dm("what does user 42 have?"));
    await read(q, "acme_user_records", { q: "42" }, "plan=pro since=2024-03");
    await marks(h, q, sid, "user-level data from mcp__fushi__acme_user_records");
  });

  it("8. an inline python3 computation: it marks, by design (python3 isn't known-local), and restarts", async () => {
    const h = world();
    const { q, sid } = await started(h, "e1", dm("what's the mean of 0.4, 0.5 and 2.1?"));
    const command = 'python3 -c "print(sum([0.4, 0.5, 2.1]) / 3)"';
    assert.equal((await q.pre("Bash", { command }, "b1")).permissionDecision, "allow", "the profile runs it");
    await marks(h, q, sid, "output of python3");
  });
});

// ---- A clean start after `/fushi new`, and FUSHI's own fixed lines (owner decision 2026-12-11) ----

/** The ops of a pack change that widens a tool (the 2026-12-10 change). */
const KEYCHAIN = [{ op: "set", tool: "acme_stats", path: ["keychain"], value: true }];

/** fushid's pack requests as a session sees them: `show` from FUSHI's own records, `change` on a card. */
const packRequests = {
  show: () => ({
    ok: true,
    text: "acme 1.0.0, installed from packSources.acme. Tools: acme_stats working (checked 09:58), acme_cli failing: likely FUSHI's setup.",
  }),
  plan: async () => ({
    ok: true,
    plan: {
      input: { action: "change", pack: "acme", ops: KEYCHAIN, pinned: "f".repeat(64) },
      shown: {
        kind: "pack_request",
        title: "Change pack acme? It widens what FUSHI can do",
        summary: "acme_stats: keychain: true",
        detail: "tools.yaml\n+    keychain: true",
        run: "Apply",
      },
      reasons: ["it widens what FUSHI can do: the Keychain"],
    },
  }),
  diagnose: async () => ({ ok: true, text: "acme_stats: working" }),
} as unknown as NonNullable<SessionManagerOptions["packRequests"]>;

/** How fushid's mark notice read before (it named the first source: a path, a program, a host). */
const oldMarkLine = (source: string) =>
  `This conversation read outside content (${source}), so it now runs with outside-content limits: no network or web, folder grants paused, and nothing it writes goes out on its own. \`/fushi new\` starts a clean conversation.`;

/**
 * The owner's DM end to end for what a conversation reads back: a fake platform that keeps FUSHI's own
 * messages, the real outbox (so a fixed line's row is marked as fushid marks it), the real router (quote
 * chains, routes back) and `chat_history` (ChatLog), one clock for all. `/fushi new` is fushid's: the router
 * closes the marked conversations, then the chat's floor moves to now (test/commands.test.ts checks the
 * command records it).
 */
function dmWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-budget-dm-")));
  const db = migratedRegistry(join(root, "home", "fushi", "registry", "fushi.sqlite"));
  let now = new Date(AT);
  const clock = () => now;
  const tick = () => {
    now = new Date(now.getTime() + 1000);
    return now;
  };
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: () => {},
    now: clock,
    prefix: "lark",
  });
  adapter.addDm("oc_dm", "owner", "t1");
  const outbox = new Outbox({
    db,
    out: {
      send: async (target, message, options) => ({
        ok: true,
        sent: await adapter.send(target, message, options),
      }),
      edit: async (chatId, messageId) => ({ ok: true, sent: { chatId, messageId } }),
    },
    resendWithinMs: () => 3_600_000,
    now: clock,
  });
  const acl = aclSchema(LARK_ADAPTERS).parse({ owner: { id: OWNER, tenantId: "lark:t1" }, chats: [] });
  const ref: { router?: ChatRouter } = {};
  const h = harness({
    db,
    home: join(root, "home"),
    persona: PERSONA,
    chatLog: new ChatLog({ db, acl: () => acl, adapter: () => adapter, now: clock }),
    extra: {
      chat: recordingChatPort(
        outboxChatPort(outbox, () => adapter.capabilities),
        () => ref.router,
      ),
      packRequests,
    },
  });
  const router = new ChatRouter({
    db,
    audit: h.audit,
    acl: () => acl,
    config: () => PersonaConfig.parse({}).routing,
    sessions: h.mgr,
    model: {
      decide: async () => {
        throw new Error("no model call in these scenarios");
      },
    },
    chat: {
      send: async (chatId, message, o) => {
        const r = await outbox.send(
          { kind: "chat", chatId, ...(o.replyTo ? { replyTo: o.replyTo } : {}) },
          message,
          {
            origin: "fushid",
          },
        );
        return r.ok ? { ok: true, messageId: r.sent.messageId } : { ok: false, reason: r.reason };
      },
    },
    readMessage: (chatId, messageId) => adapter.readMessage(chatId, messageId),
    now: clock,
  });
  ref.router = router;
  let n = 0;
  /** The owner writes in the DM (a quote-reply with `parent`), and fushid routes it. */
  const owner = async (text: string, o: { parent?: string } = {}) => {
    tick();
    const e = adapter.postWhileDown({
      id: `om_o${++n}`,
      chat: "oc_dm",
      sender: "owner",
      tenant: "t1",
      text,
      ...(o.parent ? { parent: adapter.toPlatform(o.parent) } : {}),
    });
    const before = h.sdk.queries.length;
    const r = await router.handle({
      event: e,
      decision: { kind: "allow", profile: "owner", outsideContent: false, canCommand: true, groupKind: null },
    });
    return { r, messageId: e.messageId, before };
  };
  /** The session a routed message started, its first turn in. */
  const session = async (
    r: RouteResult,
    before: number,
  ): Promise<{ q: FakeQuery; sid: string; ep: string }> => {
    assert.ok(r.kind === "new" || r.kind === "continue", JSON.stringify(r));
    await until(() => h.sdk.queries.length > before && (h.sdk.last.prompts.length ?? 0) > 0);
    const q = h.sdk.last;
    q.emit(init(`sdk-${r.episodeId}-${before}`));
    const sid = h.mgr.sessionOf(r.episodeId)?.sessionId as string;
    await until(() => getSession(db, sid)?.sdkSessionId === `sdk-${r.episodeId}-${before}`);
    return { q, sid, ep: r.episodeId };
  };
  /** A conversation reads a web page, says so, and ends its turn: it is marked, and fushid's notice follows. */
  const markedTurn = async (q: FakeQuery, sid: string, reply?: string) => {
    await page(q, "https://blog.example.org/post", "a page");
    assert.equal((await q.pre("Read", { file_path: "/etc/hosts" }, "r-cut")).permissionDecision, "deny");
    const next = await restarted(h, q, sid);
    await until(() => next.prompts.length === 1);
    if (reply !== undefined) assert.equal((await next.tool("reply", { text: reply })).isError, false);
    await finish(h, next, sid);
    await settle();
  };
  /** `/fushi new` as fushid runs it. */
  const fushiNew = () => {
    const closed = router.closeMarked(DM, OWNER);
    setChatFloor(db, { chatId: DM, at: tick(), by: OWNER });
    return closed;
  };
  /** FUSHI's messages in the DM as the platform has them. */
  const fushiTexts = () => (adapter.ownHistory.get("oc_dm") ?? []).map((m) => m.text);
  const idOf = (text: string) =>
    (adapter.ownHistory.get("oc_dm") ?? []).find((m) => m.text === text)?.messageId as string;
  /** A row as an older release wrote it (or one naming a template this release doesn't know). */
  const oldRow = async (text: string, sessionId: string | undefined, fixedLine?: string) => {
    tick();
    const sent = await adapter.send({ kind: "chat", chatId: DM }, { form: "text", text });
    const row = insertOutbox(db, {
      key: `old-${sent.messageId}`,
      origin: "fushid",
      chatId: DM,
      target: { kind: "chat", chatId: DM },
      ...(sessionId ? { sessionId } : {}),
      kind: "text",
      payload: { form: "text", text },
      ...(fixedLine ? { fixedLine } : {}),
      at: now,
    });
    markOutboxSent(db, row.outboxId, sent, now);
    return sent.messageId;
  };
  return {
    h,
    db,
    adapter,
    outbox,
    router,
    owner,
    session,
    markedTurn,
    fushiNew,
    fushiTexts,
    idOf,
    oldRow,
    tick,
  };
}

/** Within the budget, in the DM world: not marked, and its process is still the clean one it started with. */
async function stillClean(w: ReturnType<typeof dmWorld>, q: FakeQuery, sid: string): Promise<void> {
  const s = getSession(w.db, sid);
  assert.equal(s?.outsideContent, false, `marked: ${s?.outsideSources.join("; ")}`);
  assert.equal((await q.pre("Bash", { command: "echo ok" }, `after-${sid}`)).permissionDecision, "allow");
  assert.equal(q.closed, false, "no restart into the tainted owner");
  assert.ok((q.options.tools as string[]).includes("WebFetch"));
}

const fixedRow = (db: Db, messageId: string) =>
  (
    db.prepare("SELECT fixed_line FROM outbox WHERE sent_ref = ? AND kind = 'text'").get(messageId) as
      | { fixed_line: string | null }
      | undefined
  )?.fixed_line;

describe("taint budget (owner decision 2026-12-11): a clean start after /fushi new, FUSHI's fixed lines", () => {
  it("9. /fushi new, then a first turn that reads chat_history: clean, and it sees nothing from before", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "the page says hi");
    assert.ok(w.fushiTexts().includes("the page says hi"));
    assert.equal(w.fushiNew(), 1);
    const b = await w.owner("what did we talk about?");
    const B = await w.session(b.r, b.before);
    assert.notEqual(B.ep, A.ep, "a new conversation");
    const hist = await B.q.tool("chat_history", {});
    assert.equal(hist.isError, false, hist.text);
    assert.match(hist.text, /what did we talk about\?/);
    for (const before of ["the page says hi", "read https://blog.example.org/post", "read outside content"])
      assert.ok(!hist.text.includes(before), `nothing from before the floor: ${before}`);
    await stillClean(w, B.q, B.sid);
  });

  it("9, twin: the same read with no floor (a /fushi new that only closed the conversation) marks", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "the page says hi");
    assert.equal(w.router.closeMarked(DM, OWNER), 1);
    const b = await w.owner("what did we talk about?");
    const B = await w.session(b.r, b.before);
    await B.q.tool("chat_history", {});
    assert.deepEqual(getSession(w.db, B.sid)?.outsideSources, [
      "a FUSHI message a marked session wrote (web page (WebFetch))",
    ]);
  });

  it("9, after a marked conversation whose session already ended: /fushi new closes it too, the next message starts clean", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "the page says hi");
    // The live 2026-12-10 state: the marked session closed, its conversation still open.
    w.h.hub.transaction((emit) => w.h.mgr.kill(A.sid, "fushid:idle", emit));
    assert.equal(getEpisode(w.db, A.ep)?.status, "open");
    assert.equal(w.fushiNew(), 1);
    const b = await w.owner("what did we talk about?");
    const B = await w.session(b.r, b.before);
    assert.notEqual(B.ep, A.ep, "a new conversation");
    await B.q.tool("chat_history", {});
    await stillClean(w, B.q, B.sid);
  });

  it("10. a quote-reply to a marked message from before /fushi new: a clean conversation without it, and fushid's fixed line", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "the page says hi");
    w.fushiNew();
    const quoted = w.idOf("the page says hi");
    const c = await w.owner("what did you mean by that?", { parent: quoted });
    const C = await w.session(c.r, c.before);
    assert.notEqual(C.ep, A.ep, "not routed back to the closed conversation");
    assert.equal(c.r.kind, "new");
    const prompt = promptText(C.q);
    assert.match(prompt, /what did you mean by that\?/);
    assert.ok(!prompt.includes("the page says hi"), "the quoted text never reaches it");
    // fushid's one fixed line, as a reply to the owner's message, recorded as its closed template.
    await until(() => w.fushiTexts().includes(FIXED_LINES.quoteBeforeNew));
    assert.equal(w.fushiTexts().filter((t) => t === FIXED_LINES.quoteBeforeNew).length, 1);
    const line = w.idOf(FIXED_LINES.quoteBeforeNew);
    assert.equal(fixedRow(w.db, line), "quoteBeforeNew");
    assert.equal(
      w.adapter.sent.find((s) => s.messageId === w.adapter.toPlatform(line))?.replyTo,
      w.adapter.toPlatform(c.messageId),
    );
    // Reading the chat back sees that line, clean, and still nothing from before.
    const hist = await C.q.tool("chat_history", {});
    assert.ok(hist.text.includes(FIXED_LINES.quoteBeforeNew));
    assert.ok(!hist.text.includes("the page says hi"));
    await stillClean(w, C.q, C.sid);
  });

  it("10, twin: a quote-reply to a message from after /fushi new goes back to its conversation, with the quote", async () => {
    const w = dmWorld();
    w.fushiNew();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "the page says hi");
    const quoted = w.idOf("the page says hi");
    const c = await w.owner("what did you mean by that?", { parent: quoted });
    assert.ok(
      c.r.kind === "continue" && c.r.method === "reply" && c.r.episodeId === A.ep,
      JSON.stringify(c.r),
    );
    assert.ok(!w.fushiTexts().includes(FIXED_LINES.quoteBeforeNew));
    const turn = decisionsOf(w.db, DM).at(-1)?.turn as { quoteChain?: Array<{ text: string }> } | undefined;
    assert.deepEqual(
      turn?.quoteChain?.map((q) => q.text),
      ["the page says hi"],
    );
  });

  it("11. FUSHI's closed-template line read back: clean, though a marked session's turn sent it", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid);
    // The time-limit line of that marked session's turn, through the outbox as its turn sends it.
    w.tick();
    const r = await w.outbox.send({ kind: "chat", chatId: DM }, fixedText("timeLimit"), {
      origin: "fushid",
      sessionId: A.sid,
    });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(fixedRow(w.db, r.sent.messageId), "timeLimit");
    w.router.closeMarked(DM, OWNER);
    const b = await w.owner("anything new?");
    const B = await w.session(b.r, b.before);
    const hist = await B.q.tool("chat_history", {});
    assert.ok(hist.text.includes("Stopped: time limit."));
    await stillClean(w, B.q, B.sid);
  });

  for (const [name, row] of [
    [
      "an interpolated line (a path in the old mark notice), even marked as a template",
      async (w: ReturnType<typeof dmWorld>, sid: string) => {
        w.tick();
        const text = oldMarkLine("contents of /Users/owner/Downloads/q3-report.txt");
        const r = await w.outbox.send(
          { kind: "chat", chatId: DM },
          { form: "text", text, fixed: "markNotice" },
          {
            origin: "fushid",
            sessionId: sid,
          },
        );
        assert.ok(r.ok, r.ok ? "" : r.reason);
        assert.equal(fixedRow(w.db, r.sent.messageId), null, "not its template's text: no template");
      },
    ],
    [
      "the outflow line, which names a program",
      async (w: ReturnType<typeof dmWorld>, sid: string) => {
        w.tick();
        const r = await w.outbox.send(
          { kind: "chat", chatId: DM },
          { form: "text", text: outflowLine("output of python3") },
          { origin: "fushid", sessionId: sid },
        );
        assert.ok(r.ok, r.ok ? "" : r.reason);
      },
    ],
    [
      "an old row with no template recorded, though its text is one",
      (w: ReturnType<typeof dmWorld>, sid: string) => w.oldRow(FIXED_LINES.timeLimit, sid),
    ],
    [
      "a row naming a template this release doesn't know",
      (w: ReturnType<typeof dmWorld>) =>
        w.oldRow("Stopped: a reason from a newer release.", undefined, "laterLine"),
    ],
  ] as const) {
    it(`11, twin: ${name} marks`, async () => {
      const w = dmWorld();
      const a = await w.owner("read https://blog.example.org/post for me");
      const A = await w.session(a.r, a.before);
      await w.markedTurn(A.q, A.sid);
      // Only the line itself is in the window the next conversation reads (the marked turn is older).
      setChatFloor(w.db, { chatId: DM, at: w.tick(), by: OWNER });
      await row(w, A.sid);
      w.router.closeMarked(DM, OWNER);
      const b = await w.owner("anything new?");
      const B = await w.session(b.r, b.before);
      await B.q.tool("chat_history", {});
      const s = getSession(w.db, B.sid);
      assert.equal(s?.outsideContent, true);
      assert.match(
        s?.outsideSources[0] ?? "",
        /^a FUSHI message (a marked session wrote|that may quote other text)/,
      );
    });
  }

  it("12. the reworded mark notice read back: clean; it leads with what still works", async () => {
    const w = dmWorld();
    const a = await w.owner("read https://blog.example.org/post for me");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid);
    const notice = markLine().text;
    assert.ok(w.fushiTexts().includes(notice), w.fushiTexts().join("\n"));
    assert.equal(fixedRow(w.db, w.idOf(notice)), "markNotice");
    const works = notice.indexOf("What still works");
    const changed = notice.indexOf("What changed");
    const clean = notice.indexOf("`/fushi new`");
    assert.ok(works > 0 && works < changed && changed < clean, notice);
    assert.ok(!notice.includes("("), "it names no source");
    assert.ok(notice.includes("`/fushi fix <tool>`"), "and the fix command for a diagnosed tool");
    // A clean conversation that reads it back (no floor between them) stays clean.
    w.router.closeMarked(DM, OWNER);
    const b = await w.owner("what happened there?");
    const B = await w.session(b.r, b.before);
    const hist = await B.q.tool("chat_history", {});
    assert.ok(hist.text.includes("What still works here"));
    await stillClean(w, B.q, B.sid);
  });

  it("13. /fushi new, then a pack change: held on its card the first time, no refusal for a mark", async () => {
    const w = dmWorld();
    const a = await w.owner("why does acme_cli fail? read https://blog.example.org/post");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "acme_cli can't reach the Keychain");
    w.fushiNew();
    const b = await w.owner("give acme_stats the keychain");
    const B = await w.session(b.r, b.before);
    // As the 2026-12-10 sessions did: the history first, seconds into the turn.
    await B.q.tool("chat_history", {});
    const ask = { action: "change", pack: "acme", ops: KEYCHAIN };
    const held = B.q.pre(mcpName("pack_request"), ask, "p1");
    const pending = () => w.h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
    await until(() => pending().length === 1);
    const [card] = pending();
    w.h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "approve", "chat", OWNER);
    assert.equal((await held).permissionDecision, "allow");
    await stillClean(w, B.q, B.sid);
  });

  it("13, twin: the same request after a read that marks is refused for the mark", async () => {
    const w = dmWorld();
    const a = await w.owner("why does acme_cli fail? read https://blog.example.org/post");
    const A = await w.session(a.r, a.before);
    await w.markedTurn(A.q, A.sid, "acme_cli can't reach the Keychain");
    w.router.closeMarked(DM, OWNER);
    const b = await w.owner("give acme_stats the keychain");
    const B = await w.session(b.r, b.before);
    await B.q.tool("chat_history", {});
    assert.equal(getSession(w.db, B.sid)?.outsideContent, true);
    await B.q.pre("Read", { file_path: "/etc/hosts" }, "r-cut");
    const next = await restarted(w.h, B.q, B.sid);
    const r = await next.pre(
      mcpName("pack_request"),
      { action: "change", pack: "acme", ops: KEYCHAIN },
      "p1",
    );
    assert.equal(r.permissionDecision, "deny");
    assert.match(String(r.permissionDecisionReason), /read outside content.*`\/fushi new`/);
  });

  it("14. which tools do you have, are they logged in: the prompt says pack_request show, which keeps it clean", async () => {
    const w = dmWorld();
    const b = await w.owner("which tools do you have, and are they logged in?");
    const B = await w.session(b.r, b.before);
    assert.ok(JSON.stringify(B.q.options.systemPrompt).includes(TOOL_STATUS_RULE), "the owner prompt's rule");
    assert.match(TOOL_STATUS_RULE, /`mcp__fushi__pack_request` \(`show`/);
    assert.equal(
      (await B.q.pre(mcpName("pack_request"), { action: "show" }, "s1")).permissionDecision,
      "allow",
    );
    const r = await B.q.tool("pack_request", { action: "show" });
    assert.match(r.text, /acme_stats working/);
    await B.q.hook("PostToolUse", {
      tool_name: mcpName("pack_request"),
      tool_input: { action: "show" },
      tool_use_id: "s1",
      tool_response: r.text,
    });
    await stillClean(w, B.q, B.sid);
  });

  it("14, twin: asking the tool's own CLI instead marks", async () => {
    const w = dmWorld();
    const b = await w.owner("which tools do you have, and are they logged in?");
    const B = await w.session(b.r, b.before);
    const command = "acme-cli auth status";
    assert.equal((await B.q.pre("Bash", { command }, "b1")).permissionDecision, "allow");
    assert.deepEqual(getSession(w.db, B.sid)?.outsideSources, ["output of acme-cli"]);
  });
});
