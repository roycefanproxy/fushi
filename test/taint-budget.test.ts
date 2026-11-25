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
import { FORWARD_HEAD } from "../src/core/adapter/forward.ts";
import { imageSize } from "../src/core/adapter/images.ts";
import { ImageSender, sendableType } from "../src/core/adapter/imagesend.ts";
import type { ImageTool, SvgTool } from "../src/core/adapter/imagetool.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import type { ToolResult } from "../src/core/manifests/run.ts";
import { parseToolsYaml, type ToolSpec } from "../src/core/manifests/schema.ts";
import { getSession, openRegistry } from "../src/core/registry/index.ts";
import { Scheduler } from "../src/core/scheduler/scheduler.ts";
import type { SessionManagerOptions } from "../src/core/sessions/manager-types.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { markLine, restartRefusal } from "../src/core/sessions/ruleoftwo.ts";
import { settle } from "./support/clock.ts";
import type { FakeQuery } from "./support/fake-sdk.ts";
import { hole } from "./support/holes.ts";
import { realPng } from "./support/images.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import {
  DM,
  dm,
  finish,
  type Harness,
  harness,
  OWNER,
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
  assert.ok(h.chat.texts().includes(markLine(first)), "the owner hears it once");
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
