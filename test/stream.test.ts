import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FAKE_CAPABILITIES } from "../src/adapters/fake/index.ts";
import { LARK_CAPABILITIES } from "../src/adapters/lark/adapter.ts";
import type {
  Capabilities,
  OutboundMessage,
  ProgressHandle,
  ProgressSummary,
  ProgressView,
} from "../src/core/adapter/contract.ts";
import { planForm } from "../src/core/adapter/forms.ts";
import {
  formatDuration,
  PROGRESS_AFTER_MS,
  PROGRESS_IDLE,
  PROGRESS_MIN_INTERVAL_MS,
  PROGRESS_STEPS_MAX,
  PROGRESS_TICK_MS,
  PROGRESS_TRAIL_MAX,
  ProgressCard,
} from "../src/core/adapter/stream.ts";
import { progressStep } from "../src/core/sessions/stream.ts";
import { ManualClock } from "./support/clock.ts";

type Op = { at: number; op: "open" | "update" | "close"; view?: ProgressView; summary?: ProgressSummary };

/** These tests run with a 3 s threshold; fushid's default is PROGRESS_AFTER_MS (20 s). */
const AFTER = 3_000;

function card(o: { refuseOpen?: boolean; failClose?: boolean; minIntervalMs?: number; since?: number } = {}) {
  const clock = new ManualClock();
  const ops: Op[] = [];
  const logs: string[] = [];
  const handle: ProgressHandle = { chatId: "fake:c", messageId: "fake:p1", ref: "card-1" };
  const progress = new ProgressCard({
    afterMs: AFTER,
    ...(o.minIntervalMs !== undefined ? { minIntervalMs: o.minIntervalMs } : {}),
    ...(o.since !== undefined ? { since: o.since } : {}),
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (m) => logs.push(m),
    target: {
      open: async (view) => {
        ops.push({ at: clock.now, op: "open", view });
        return o.refuseOpen ? undefined : handle;
      },
      update: async (_h, view) => {
        ops.push({ at: clock.now, op: "update", view });
        return true;
      },
      close: async (_h, summary) => {
        ops.push({ at: clock.now, op: "close", summary });
        return o.failClose ? { ok: false as const, reason: "card update refused" } : { ok: true as const };
      },
    },
  });
  const record = (tool: string, input: unknown) => {
    const s = progressStep(tool, input);
    if (s) progress.step(s.step, s.tally);
  };
  return { clock, ops, logs, progress, record };
}

describe("the progress card", () => {
  it("opens only after the threshold, then updates no faster than the interval, then closes", async () => {
    const c = card();
    c.record("Read", { file_path: "/r/README.md" });
    await c.clock.advance(AFTER - 1);
    assert.equal(c.ops.length, 0, "nothing before the threshold");
    await c.clock.advance(1);
    assert.deepEqual(c.ops[0], { at: AFTER, op: "open", view: { activity: "Read file · 3 s" } });
    for (let i = 0; i < 30; i++) {
      c.record("Bash", { command: `tool${i % 3} --x ${i}` });
      await c.clock.advance(100);
    }
    const updates = c.ops.filter((o) => o.op === "update");
    assert.ok(updates.length >= 4 && updates.length <= 7, String(updates.length));
    for (let i = 1; i < c.ops.length; i++)
      assert.ok(
        (c.ops[i]?.at ?? 0) - (c.ops[i - 1]?.at ?? 0) >= PROGRESS_MIN_INTERVAL_MS,
        `op ${i} too soon`,
      );
    await c.clock.advance(PROGRESS_MIN_INTERVAL_MS);
    assert.equal(
      c.ops.at(-1)?.view?.activity,
      "… · tool1 · tool2 · tool0 · tool1 · tool2 · 6 s",
      "the latest steps and the elapsed time",
    );
    await c.progress.close();
    assert.equal(c.ops.at(-1)?.op, "close");
    await c.progress.close();
    assert.equal(c.ops.filter((o) => o.op === "close").length, 1, "closed once");
    c.record("Read", { file_path: "/r/a" });
    c.progress.activity("after");
    await c.clock.advance(20_000);
    assert.equal(c.ops.at(-1)?.op, "close", "nothing after close");
  });

  it("the live line: steps with repeats folded, a note until the next step, the elapsed time", async () => {
    const c = card();
    c.progress.working();
    await c.clock.advance(AFTER);
    assert.equal(c.ops[0]?.view?.activity, `${PROGRESS_IDLE} · 3 s`, "text being written opens it, unnamed");
    c.record("Read", { file_path: "/r/a.ts" });
    c.record("Read", { file_path: "/r/b.ts" });
    c.record("Bash", { command: "git log -5 /srv/x" });
    c.progress.activity("writing the answer…");
    await c.clock.advance(PROGRESS_MIN_INTERVAL_MS);
    assert.equal(c.ops.at(-1)?.view?.activity, "Read file ×2 · git log · writing the answer… · 4 s");
    c.record("mcp__fushi__code_search", { q: "retry" });
    await c.clock.advance(PROGRESS_MIN_INTERVAL_MS);
    assert.equal(c.ops.at(-1)?.view?.activity, "Read file ×2 · git log · code_search · 4 s");
    assert.equal(PROGRESS_TRAIL_MAX, 5);
  });

  it("an open card's elapsed time moves on by itself; nothing ticks before it opens or after it closes", async () => {
    const c = card();
    c.record("Read", { file_path: "/r/a.ts" });
    await c.clock.advance(AFTER);
    await c.clock.advance(PROGRESS_TICK_MS * 2);
    assert.deepEqual(
      c.ops.map((o) => o.view?.activity),
      ["Read file · 3 s", "Read file · 8 s", "Read file · 13 s"],
    );
    await c.progress.close();
    const n = c.ops.length;
    await c.clock.advance(PROGRESS_TICK_MS * 4);
    assert.equal(c.ops.length, n);
    assert.deepEqual(c.clock.pending, [], "no timer left behind");
  });

  it("takes no text at all: there is no way to hand a card the answer or the model's thinking", () => {
    const c = card();
    for (const name of ["text", "settle", "thinking", "answer"])
      assert.equal(name in c.progress, false, `ProgressCard has no ${name}`);
  });

  it("the headline (the session's `now`) sits above the activity, replaced in place; it opens no card and goes at the collapse", async () => {
    const c = card();
    c.progress.headline("Moving the tool handlers");
    await c.clock.advance(AFTER * 2);
    assert.equal(c.ops.length, 0, "a status line alone is no work: no card");
    c.record("Read", { file_path: "/r/a.ts" });
    await c.clock.advance(0);
    assert.deepEqual(c.ops[0]?.view, { headline: "Moving the tool handlers", activity: "Read file · 6 s" });
    c.progress.headline("Running the session tests");
    await c.clock.advance(PROGRESS_MIN_INTERVAL_MS);
    assert.deepEqual(c.ops.at(-1), {
      at: AFTER * 2 + PROGRESS_MIN_INTERVAL_MS,
      op: "update",
      view: { headline: "Running the session tests", activity: "Read file · 7 s" },
    });
    c.progress.headline("");
    await c.clock.advance(PROGRESS_MIN_INTERVAL_MS);
    assert.deepEqual(c.ops.at(-1)?.view, { activity: "Read file · 7 s" }, '"" removes it');
    c.progress.headline("Pushing");
    await c.progress.close();
    const closed = c.ops.at(-1);
    assert.equal(closed?.op, "close");
    assert.doesNotMatch(
      JSON.stringify(closed?.summary),
      /Pushing|Running/,
      "the collapsed card is fushid's own",
    );
  });

  it("the turn's last card takes the turn's own line under its summary, waiting for it", async () => {
    const c = card();
    c.record("Read", { file_path: "/r/a.ts" });
    await c.clock.advance(AFTER);
    let facts: (line: string) => void = () => {};
    const closed = c.progress.close("done", new Promise((r) => (facts = r)));
    await c.clock.advance(0);
    assert.equal(c.ops.at(-1)?.op, "open", "the collapse waits for the turn's line");
    c.record("Bash", { command: "git log" });
    facts("Turn: 4 min · 2 commits · pushed fushi/retry");
    await closed;
    const summary = c.ops.at(-1)?.summary;
    assert.equal(summary?.line, "✓ Done · read 1 file · 3 s", "nothing after close counts");
    assert.equal(summary?.turn, "Turn: 4 min · 2 commits · pushed fushi/retry");
    const failing = card();
    failing.record("Read", { file_path: "/r/a.ts" });
    await failing.clock.advance(AFTER);
    await failing.progress.close("failed", Promise.reject(new Error("git died")));
    assert.equal(failing.ops.at(-1)?.summary?.turn, undefined, "a failed line leaves the summary alone");
  });

  it("a stretch that finishes within the threshold never gets a card", async () => {
    const c = card();
    c.record("Read", { file_path: "/r/a.ts" });
    c.progress.working();
    await c.clock.advance(AFTER - 500);
    await c.progress.close();
    await c.clock.advance(10_000);
    assert.deepEqual(c.ops, []);
  });

  it("the threshold runs from the segment's start, not the first real work: a silent stretch counts", async () => {
    const c = card();
    await c.clock.advance(AFTER * 2);
    assert.equal(c.ops.length, 0, "no card without real work, however long");
    c.record("mcp__fushi__code_search", { q: "x" });
    await c.clock.advance(0);
    assert.deepEqual(c.ops[0], { at: 6_000, op: "open", view: { activity: "code_search · 6 s" } });
  });

  it("the first segment's clock starts at the message's arrival: the card opens AFTER after it", async () => {
    const c = card({ since: -2_000 });
    c.record("Read", { file_path: "/r/a.ts" });
    await c.clock.advance(AFTER - 2_000 - 1);
    assert.equal(c.ops.length, 0);
    await c.clock.advance(1);
    assert.deepEqual(c.ops[0], { at: 1_000, op: "open", view: { activity: "Read file · 3 s" } });
    await c.progress.close();
    assert.match(c.ops.at(-1)?.summary?.line ?? "", /^✓ Done · read 1 file · 3 s$/, "elapsed since arrival");
    // An arrival long before the turn: real work gets its card at once.
    const late = card({ since: -60_000 });
    late.progress.working();
    await late.clock.advance(0);
    assert.deepEqual(late.ops[0], { at: 0, op: "open", view: { activity: `${PROGRESS_IDLE} · 1 min` } });
    // An arrival in the future (a skewed clock) counts as now.
    const skew = card({ since: 60_000 });
    skew.record("Read", { file_path: "/r/a.ts" });
    await skew.clock.advance(AFTER);
    assert.deepEqual(skew.ops[0]?.at, AFTER);
  });

  it("fushid's threshold is 20 s: a normal reply never gets a card", () => {
    assert.equal(PROGRESS_AFTER_MS, 20_000);
  });

  it("a refused open means no card for the segment; a failed collapse is logged once", async () => {
    const r = card({ refuseOpen: true });
    r.progress.activity("x");
    await r.clock.advance(AFTER);
    r.progress.activity("y");
    await r.clock.advance(5_000);
    await r.progress.close();
    assert.deepEqual(
      r.ops.map((o) => o.op),
      ["open"],
    );
    const f = card({ failClose: true });
    f.progress.activity("x");
    await f.clock.advance(AFTER);
    await f.progress.close();
    await f.progress.close();
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0] ?? "", /progress card fake:p1 not collapsed: card update refused/);
  });

  for (const [outcome, head] of [
    ["done", "✓ Done"],
    ["stopped", "✗ Stopped"],
    ["failed", "✗ Failed"],
  ] as const) {
    it(`collapses to "${head} · <counts> · <duration>" when the segment ends ${outcome}`, async () => {
      const c = card();
      c.record("Read", { file_path: "/r/README.md" });
      await c.clock.advance(AFTER);
      c.record("Grep", { pattern: "retry" });
      c.record("Read", { file_path: "/r/src/a.ts" });
      c.record("mcp__fushi__reply", { text: "x" });
      await c.clock.advance(39_000);
      await c.progress.close(outcome);
      await c.progress.close("failed");
      const closes = c.ops.filter((o) => o.op === "close");
      assert.equal(closes.length, 1, "closed once; the first outcome holds");
      assert.deepEqual(closes[0]?.summary, {
        outcome,
        line: `${head} · read 2 files · ran 1 search · 42 s`,
        steps: [{ label: "Read file" }, { label: "Grep" }, { label: "Read file" }],
        more: 0,
      });
    });
  }

  it("a segment that did nothing countable says only how long it took", async () => {
    const c = card();
    c.record("TodoWrite", { todos: [] });
    await c.clock.advance(AFTER);
    await c.progress.close();
    const summary = c.ops.find((o) => o.op === "close")?.summary;
    assert.equal(summary?.line, "✓ Done · 3 s");
    assert.deepEqual(summary?.steps, [{ label: "TodoWrite" }]);
  });

  it("caps the steps list and counts the rest", async () => {
    const c = card();
    for (let i = 0; i < PROGRESS_STEPS_MAX + 7; i++) c.record("Bash", { command: `echo ${i}` });
    await c.clock.advance(AFTER);
    assert.equal(c.ops[0]?.view?.activity, "echo ×27 · 3 s");
    await c.progress.close();
    const summary = c.ops.find((o) => o.op === "close")?.summary;
    assert.equal(summary?.steps.length, PROGRESS_STEPS_MAX);
    assert.equal(summary?.steps[0]?.label, "echo");
    assert.equal(summary?.more, 7);
    assert.match(summary?.line ?? "", /^✓ Done · ran 27 commands · 3 s$/);
  });

  it("formats durations", () => {
    assert.deepEqual([0, 999, 42_000, 60_000, 185_000, 3_600_000, 3_720_000].map(formatDuration), [
      "0 s",
      "1 s",
      "42 s",
      "1 min",
      "3 min 5 s",
      "1 h",
      "1 h 2 min",
    ]);
  });

  it("never updates faster than the adapter declares", async () => {
    const c = card({ minIntervalMs: 2_000 });
    c.progress.activity("a");
    await c.clock.advance(AFTER);
    for (let i = 0; i < 20; i++) {
      c.record("Bash", { command: `p${i}` });
      await c.clock.advance(250);
    }
    assert.ok(c.ops.length > 2);
    for (let i = 1; i < c.ops.length; i++) assert.ok((c.ops[i]?.at ?? 0) - (c.ops[i - 1]?.at ?? 0) >= 2_000);
  });
});

describe("progress steps", () => {
  it("the same sanitised label in every chat; the reply tool is no step", () => {
    assert.deepEqual(progressStep("Bash", { command: "pnpm   test\n --watch" })?.step, {
      label: "pnpm test",
    });
    assert.deepEqual(progressStep("Read", { file_path: "/home/me/src/adapters/lark/cards.ts" })?.step, {
      label: "Read file",
    });
    assert.deepEqual(progressStep("mcp__fushi__code_search", { q: "retry policy" })?.step, {
      label: "code_search",
    });
    assert.equal(progressStep("mcp__docs__fetch", { id: "1" })?.step.label, "docs/fetch");
    assert.equal(progressStep("mcp__fushi__reply", { text: "the answer" }), undefined);
  });

  it("never carries an argument", () => {
    const calls: Array<[string, unknown]> = [
      ["Read", { file_path: "/secret/payroll.csv" }],
      ["Bash", { command: "cat /secret/payroll.csv" }],
      ["Grep", { pattern: "salary" }],
      ["WebFetch", { url: "https://internal.example/x?token=abc" }],
      ["mcp__fushi__code_search", { q: "salary table" }],
      ["mcp__docs__fetch", { id: "secret-doc" }],
    ];
    const steps = calls.map(([tool, input]) => progressStep(tool, input)?.step);
    assert.deepEqual(steps, [
      { label: "Read file" },
      { label: "cat" },
      { label: "Grep" },
      { label: "Web fetch" },
      { label: "code_search" },
      { label: "docs/fetch" },
    ]);
    assert.doesNotMatch(JSON.stringify(steps), /secret|payroll|salary|token|internal/);
  });
});

describe("message form fallbacks", () => {
  const none: Capabilities = {
    ...FAKE_CAPABILITIES,
    cards: false,
    cardButtons: false,
    reactions: false,
    stickers: false,
    editInPlace: false,
    mentions: false,
  };
  const token = { purpose: "approval" as const, refId: "a1", hash: "a".repeat(64), nonce: "b".repeat(32) };
  const forms: OutboundMessage[] = [
    { form: "text", text: "hi", mention: ["fake:x"] },
    { form: "ack", on: "fake:m", signal: "seen" },
    { form: "react", on: "fake:m", emoji: "laugh" },
    { form: "sticker", sticker: "fake:s" },
    { form: "status", title: "Checking", text: "working", state: "working", stop: token },
    { form: "status", title: "Checking", text: "done", state: "done" },
    { form: "details", title: "T", summary: "S", sections: [{ title: "A", body: "B" }] },
    {
      form: "approval",
      title: "Approve?",
      summary: "s",
      action: "git push",
      reasons: [],
      token,
      buttons: [],
    },
  ];

  it("renders every form natively where the platform supports it", () => {
    for (const caps of [LARK_CAPABILITIES, FAKE_CAPABILITIES]) {
      for (const m of forms) assert.deepEqual(planForm(m, caps), m);
    }
  });

  it("falls back to text, or nothing, where a capability is missing", () => {
    assert.deepEqual(
      forms.map((m) => planForm(m, none)),
      [
        { form: "text", text: "hi" },
        { form: "text", text: "👀" },
        undefined,
        undefined,
        undefined,
        { form: "text", text: "Checking: done" },
        { form: "text", text: "T\n\nS\n\nA\nB" },
        { form: "text", text: "Approve?\ns\ngit push\nDecide with `fushi approvals`." },
      ],
    );
  });

  it("a summary of several groups' setup is a card with buttons, else a text pointing at /fushi groups", () => {
    const g = (name: string, memberCount: number) => ({
      chatId: `fake:${name}`,
      name,
      memberCount,
      outsideMembers: 0,
      otherBotCount: 0,
      botMembers: [],
    });
    const m: OutboundMessage = {
      form: "setup_list",
      rows: [g("A", 3), g("B", 5)].map((group) => ({
        group,
        suggestedKind: "team" as const,
        token: { ...token, purpose: "setup" as const, refId: group.chatId },
        buttons: [{ label: "Team", choice: "allow_team" }],
      })),
    };
    assert.deepEqual(planForm(m, LARK_CAPABILITIES), m);
    assert.deepEqual(planForm(m, none), {
      form: "text",
      text: 'FUSHI was added to 2 groups:\n- "A" (3 members)\n- "B" (5 members)\nDecide with `/fushi groups`.',
    });
  });

  it("drops the Stop button from a status card where cards have no buttons", () => {
    const planned = planForm(forms[4] as OutboundMessage, { ...FAKE_CAPABILITIES, cardButtons: false });
    assert.deepEqual(planned, { form: "status", title: "Checking", text: "working", state: "working" });
  });
});
