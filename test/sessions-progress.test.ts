// T7 sessions against a fake Agent SDK: the progress card split at each reply. The world is
// test/support/sessions-world.ts; the sessions tests are split over test/sessions-*.test.ts so their files
// run in parallel.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { Intake } from "../src/core/adapter/intake.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { getSession } from "../src/core/registry/index.ts";
import { CARD_WAIT_MS, progressStopClicks, type SessionManager } from "../src/core/sessions/index.ts";
import { settle } from "./support/clock.ts";
import { assistant, failure, streamEvent, success, toolResult, until } from "./support/fake-sdk.ts";
import {
  AFTER,
  ALICE,
  AT,
  activityOf,
  codingStarted,
  DM,
  dm,
  evs,
  finish,
  grp,
  harness,
  OWNER,
  SECRET,
  started,
} from "./support/sessions-world.ts";

// The card clicks' dedup IDs (the world's dm and grp number their own).
let k = 0;

/** Whether a card was open (sent, not yet collapsed) when any message went out: a card above its reply. */
const cardOpenAtSend = (log: readonly string[]): boolean => {
  let open = 0;
  for (const l of log) {
    if (l === "open") open++;
    else if (l === "close") open = Math.max(0, open - 1);
    else if (l === "send" && open > 0) return true;
  }
  return false;
};

const readCall = (id: string, path = "/r/README.md") =>
  assistant([{ type: "tool_use", id, name: "Read", input: { file_path: path } }]);
const searchCall = (id: string) =>
  assistant([{ type: "tool_use", id, name: "mcp__fushi__code_search", input: { q: "retry" } }]);

describe("sessions: the progress card is split at each reply", () => {
  it("never contains answer or thinking text, in any chat (property over streamed deltas)", async () => {
    const piece = fc.string({ minLength: 1, maxLength: 24 }).map((x) => `ZQX${x}`);
    const beat = fc.oneof(
      fc.record({ kind: fc.constant("text" as const), s: piece }),
      fc.record({ kind: fc.constant("thinking" as const), s: piece }),
      fc.record({ kind: fc.constant("reply" as const), s: piece, cut: fc.nat(40) }),
      fc.record({
        kind: fc.constant("tool" as const),
        tool: fc.constantFrom("Read", "Bash", "Grep", "Agent"),
      }),
      fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(0, 600, 3_000, 6_000) }),
    );
    let n = 0;
    let withCards = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(beat, { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        piece,
        async (beats, inDm, last) => {
          // A 3 s threshold, so short runs reach it too.
          const h = harness({ persona: { replies: { progressAfterMs: 3_000 } } });
          const { q, sid } = await started(h, `p${++n}`, inDm ? dm("explain") : grp("explain"));
          let i = 0;
          for (const b of beats) {
            i++;
            if (b.kind === "wait") await h.clock.advance(b.ms);
            else if (b.kind === "text")
              q.emit(
                streamEvent({ type: "message_start" }),
                streamEvent({
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                }),
                streamEvent({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: b.s },
                }),
                assistant([{ type: "text", text: b.s }]),
              );
            else if (b.kind === "thinking")
              q.emit(
                streamEvent({ type: "message_start" }),
                streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
                streamEvent({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: b.s },
                }),
                assistant([{ type: "thinking", thinking: b.s, signature: "x" }]),
              );
            else if (b.kind === "tool") {
              const input =
                b.tool === "Read"
                  ? { file_path: "/ZQX/secret.md" }
                  : b.tool === "Bash"
                    ? { command: "cat /ZQX/a 'ZQX b'" }
                    : b.tool === "Grep"
                      ? { pattern: "ZQX" }
                      : { subagent_type: "Explore", prompt: "ZQX" };
              q.emit(assistant([{ type: "tool_use", id: `t${i}`, name: b.tool, input }]));
            } else {
              const json = JSON.stringify({ text: b.s });
              const cut = Math.min(b.cut, json.length);
              q.emit(
                streamEvent({ type: "message_start" }),
                streamEvent({
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "tool_use", id: `r${i}`, name: "mcp__fushi__reply" },
                }),
                streamEvent({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "input_json_delta", partial_json: json.slice(0, cut) },
                }),
                streamEvent({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "input_json_delta", partial_json: json.slice(cut) },
                }),
              );
              await h.clock.advance(600);
              await q.tool("reply", { text: b.s });
            }
          }
          await finish(h, q, sid, last);
          await h.clock.advance(CARD_WAIT_MS);
          const cards = JSON.stringify(h.chat.cards);
          assert.doesNotMatch(cards, /ZQX/, cards);
          assert.ok(
            h.chat.cards.every((c) => c.view === undefined || Object.keys(c.view).join() === "activity"),
          );
          assert.equal(cardOpenAtSend(h.chat.log), false, h.chat.log.join(" "));
          if (!inDm) assert.deepEqual(h.chat.cards, [], "never a card in a group");
          if (h.chat.log.includes("open")) withCards++;
        },
      ),
      {
        numRuns: 25,
        // Only about one random run in five opens a card, so some seeds open none: this example always
        // opens one, splits it at a reply and opens a second below it, whatever the seed.
        examples: [
          [
            [
              { kind: "tool", tool: "Read" },
              { kind: "text", s: "ZQXdraft" },
              { kind: "wait", ms: 3_000 },
              { kind: "thinking", s: "ZQXthought" },
              { kind: "reply", s: "ZQXfirst", cut: 5 },
              { kind: "tool", tool: "Bash" },
              { kind: "wait", ms: 6_000 },
              { kind: "reply", s: "ZQXsecond", cut: 0 },
            ],
            true,
            "ZQXlast",
          ],
        ],
      },
    );
    assert.ok(withCards > 0, "the example opened cards");
  });

  it("collapses the card before the first reply is sent, over the steps before it", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("why?"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    q.emit(searchCall("t2"));
    await h.clock.advance(1_000);
    const sent = await q.tool("reply", { text: "Because of the retry storm." });
    assert.equal(sent.isError, false);
    assert.deepEqual(h.chat.log, ["open", "update", "close", "send"], "the card collapsed, then the reply");
    const a = h.chat.cards.find((c) => c.op === "close")?.summary;
    assert.equal(a?.outcome, "done");
    assert.match(a?.line ?? "", /^✓ Done · read 1 file · used 1 other tool · \d+ s$/);
    assert.deepEqual(a?.steps, [{ label: "Read file" }, { label: "code_search" }]);
    await finish(h, q, sid, "Because of the retry storm.");
    await h.clock.advance(10_000);
    assert.deepEqual(h.chat.log, ["open", "update", "close", "send"], "turn end posts nothing new above it");
    assert.equal(h.chat.sent.length, 1);
  });

  it("a coding session's card and replies go in its own thread in the DM, under its header (owner decision 2026-12-13)", async () => {
    const { h, q, sid } = await codingStarted();
    h.db.prepare("UPDATE episodes SET root_message_id = 'lark:om_hdr' WHERE episode_id = 'c1'").run();
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.equal(h.chat.cards.find((c) => c.op === "open")?.replyTo, "lark:om_hdr", "the card in its thread");
    assert.equal((await q.tool("reply", { text: "Which branch?" })).isError, false);
    assert.equal(h.chat.sent.at(-1)?.replyTo, "lark:om_hdr", "the reply in its thread");
    await finish(h, q, sid);
  });

  it("a coding session whose thread the platform refused opens its card in the chat itself", async () => {
    const { h, q, sid } = await codingStarted();
    h.db
      .prepare(
        "UPDATE episodes SET root_message_id = 'lark:om_hdr', threadless_at = '2026-12-13T10:00:00Z' WHERE episode_id = 'c1'",
      )
      .run();
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.equal(h.chat.cards.find((c) => c.op === "open")?.replyTo, undefined);
    await finish(h, q, sid);
  });

  it("work after a reply past the threshold gets its own card below the reply, collapsed before the next", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("dig in"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    await q.tool("reply", { text: "First finding." });
    q.emit(searchCall("t2"), readCall("t3", "/r/b.ts"));
    await h.clock.advance(AFTER - 1);
    assert.deepEqual(h.chat.log, ["open", "close", "send"], "no new card before the threshold");
    await h.clock.advance(1);
    await until(() => h.chat.log.length === 4);
    assert.deepEqual(h.chat.log, ["open", "close", "send", "open"], "card B is posted below reply 1");
    assert.equal(activityOf(h.chat.cards.at(-1)?.view), "code_search · Read file", "only its own steps");
    await q.tool("reply", { text: "Second finding." });
    assert.deepEqual(h.chat.log, ["open", "close", "send", "open", "close", "send"]);
    const [a, b] = h.chat.cards.filter((c) => c.op === "close").map((c) => c.summary);
    assert.deepEqual(a?.steps, [{ label: "Read file" }]);
    assert.deepEqual(b?.steps, [{ label: "code_search" }, { label: "Read file" }]);
    assert.match(b?.line ?? "", /^✓ Done · used 1 other tool · read 1 file · \d+ s$/);
    await finish(h, q, sid);
    await h.clock.advance(10_000);
    assert.deepEqual(h.chat.texts(), ["First finding.", "Second finding."]);
    assert.equal(cardOpenAtSend(h.chat.log), false);
    assert.equal(h.chat.log.length, 6, "turn end adds nothing");
  });

  it("`session_note`'s `now` is the card's headline, replaced in place and carried to the next segment's card", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("dig in"));
    const noted = await q.tool("session_note", { now: "Reading the retry code" });
    assert.match(noted.text, /`now` shows on your progress card \(no notification\)/);
    assert.deepEqual(h.chat.log, [], "a status line alone opens no card");
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.equal(h.chat.cards[0]?.view?.headline, "Reading the retry code");
    await q.tool("session_note", { now: "Checking  the\nlogs" });
    await h.clock.advance(1_000);
    await until(() => h.chat.cards.at(-1)?.view?.headline === "Checking the logs");
    assert.equal(h.chat.cards.at(-1)?.op, "update", "replaced in place: an edit, no new message");
    assert.equal(h.chat.sent.length, 0);
    await q.tool("reply", { text: "First finding." });
    q.emit(searchCall("t2"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.length === 5);
    assert.equal(
      h.chat.cards.at(-1)?.view?.headline,
      "Checking the logs",
      "the next segment's card shows it",
    );
    // A blocked `now` is refused with the reason, and nothing of the call is recorded.
    const blocked = await q.tool("session_note", { now: `Trying ${SECRET}`, label: "leaky" });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /^not noted: `now` blocked \(secret\): line 1 holds a known secret value/);
    assert.doesNotMatch(blocked.text, new RegExp(SECRET));
    assert.notEqual(getSession(h.db, sid)?.label, "leaky");
    await h.clock.advance(10_000);
    assert.doesNotMatch(JSON.stringify(h.chat.cards), new RegExp(SECRET));
    await finish(h, q, sid);
  });

  it("on the time limit a held reply still goes out once, after the card and before fushid's line", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("dig in"));
    for (const n of [1, 2, 3]) await q.tool("reply", { text: `status ${n}` });
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.match((await q.tool("reply", { text: "The result so far." })).text, /^held: /);
    await h.clock.advance(20 * 60_000);
    q.emit(failure(["interrupted"]));
    await until(() => h.chat.sent.length === 5);
    await h.clock.advance(10_000);
    assert.deepEqual(h.chat.texts().slice(3), ["The result so far.", "Stopped: time limit."]);
    assert.deepEqual(h.chat.log.slice(-3), ["close", "send", "send"], "card, held reply, fushid's line");
    const summary = h.chat.cards.find((c) => c.op === "close")?.summary;
    assert.match(summary?.turn ?? "", /stopped: time limit$/);
    assert.equal(h.chat.sent.length, 5, "each once");
  });

  it("on the disk guard's interrupt a coding turn's held reply still goes out, then fushid's line", async () => {
    const { h, q } = await codingStarted();
    // A coding turn's limit is 8 messages; the 9th is held.
    for (let n = 1; n <= 8; n++) await q.tool("reply", { text: `status ${n}` });
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.match((await q.tool("reply", { text: "The retry fix so far." })).text, /^held: /);
    const sent = h.chat.sent.length;
    assert.equal(h.mgr.setCodingHold(true, "low disk (14 GiB free)"), 1);
    q.emit(failure(["interrupted"]));
    await until(() => h.chat.sent.length === sent + 2);
    await h.clock.advance(10_000);
    assert.deepEqual(h.chat.texts().slice(-2), ["The retry fix so far.", "Stopped: low disk (14 GiB free)."]);
    assert.deepEqual(h.chat.log.slice(-3), ["close", "send", "send"], "card, held reply, fushid's line");
    assert.equal(h.chat.sent.length, sent + 2, "each once");
  });

  for (const how of ["ends well", "is stopped", "is killed"] as const)
    it(`a reply held past the limit goes out once after the last card when the turn ${how === "ends well" ? "ends well; never when it" : how}`, async () => {
      const h = harness();
      const { q, sid } = await started(h, "e1", dm("dig in"));
      for (const n of [1, 2, 3]) await q.tool("reply", { text: `status ${n}` });
      q.emit(readCall("t1"));
      await h.clock.advance(AFTER);
      await until(() => h.chat.log.includes("open"));
      assert.match((await q.tool("reply", { text: "first result" })).text, /^held: /);
      assert.match((await q.tool("reply", { text: "The result." })).text, /^held: /);
      assert.equal(h.chat.sent.length, 3);
      if (how === "ends well") {
        await finish(h, q, sid);
        await until(() => h.chat.sent.length === 4);
        await h.clock.advance(10_000);
        assert.deepEqual(h.chat.texts(), ["status 1", "status 2", "status 3", "The result."]);
        assert.deepEqual(h.chat.log.slice(-2), ["close", "send"], "after the card collapsed");
        // A later stop of the idle session sends nothing more.
        h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit));
      } else {
        h.hub.transaction((emit) =>
          how === "is stopped" ? h.mgr.stop(sid, "console", emit) : h.mgr.kill(sid, "console", emit),
        );
        q.emit(success(""));
        await h.clock.advance(10_000);
      }
      await h.clock.advance(10_000);
      assert.equal(h.chat.sent.length, how === "ends well" ? 4 : 3, how);
    });

  it("short work after a reply gets no card; its steps stay in the transcript only", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("dig in"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    await q.tool("reply", { text: "Answer." });
    q.emit(searchCall("t2"), toolResult("t2", "hits"));
    await h.clock.advance(2_000);
    await finish(h, q, sid);
    await h.clock.advance(10_000);
    assert.deepEqual(h.chat.log, ["open", "close", "send"]);
    assert.ok(
      evs(h, "session.message").some(
        (e) => (e.data as { entry: { name?: string } }).entry.name === "mcp__fushi__code_search",
      ),
      "the step is still recorded",
    );
  });

  for (const [how, head] of [
    ["fails", "✗ Failed"],
    ["is stopped", "✗ Stopped"],
    ["ends well", "✓ Done"],
  ] as const) {
    it(`a turn that ${how} after a reply finalizes the last segment's card below that reply`, async () => {
      const h = harness();
      const { q, sid } = await started(h, "e1", dm("dig in"));
      q.emit(readCall("t1"));
      await h.clock.advance(AFTER);
      await until(() => h.chat.log.includes("open"));
      await q.tool("reply", { text: "So far: X." });
      q.emit(searchCall("t2"));
      await h.clock.advance(AFTER);
      await until(() => h.chat.log.length === 4);
      if (how === "fails") q.emit(failure(["model error"]));
      else if (how === "is stopped") h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit));
      else q.emit(success(""));
      await until(() => h.chat.log.length >= 5);
      await h.clock.advance(10_000);
      const expected = ["open", "close", "send", "open", "close"];
      if (how === "fails") expected.push("send");
      assert.deepEqual(h.chat.log, expected);
      const [a, b] = h.chat.cards.filter((c) => c.op === "close").map((c) => c.summary);
      assert.equal(a?.outcome, "done", "the card above the reply keeps its own line");
      assert.ok(b?.line.startsWith(`${head} · `), String(b?.line));
      // The turn's last card (not its first) carries the turn's own line: its time, why it stopped.
      assert.equal(a?.turn, undefined, "a card closed before a reply is no turn's end");
      assert.match(
        b?.turn ?? "",
        how === "is stopped" ? /^Turn: \d+ s · stopped by owner$/ : /^Turn: \d+ s$/,
      );
      assert.deepEqual(b?.steps, [{ label: "code_search" }]);
      assert.deepEqual(h.chat.texts()[0], "So far: X.");
      if (how === "fails") assert.match(h.chat.texts()[1] ?? "", /^I hit an error and stopped here/);
    });
  }

  it("a collapse that never answers holds the reply at most CARD_WAIT_MS, logged once; the reply goes out", async () => {
    const h = harness();
    h.chat.hangCollapse = true;
    const { q } = await started(h, "e1", dm("q"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    let done = false;
    const sent = q.tool("reply", { text: "The answer." }).then((r) => {
      done = true;
      return r;
    });
    await h.clock.advance(CARD_WAIT_MS - 1);
    assert.equal(done, false);
    assert.equal(h.chat.sent.length, 0, "the reply waits for the collapse");
    await h.clock.advance(1);
    assert.equal((await sent).isError, false);
    assert.deepEqual(h.chat.texts(), ["The answer."]);
    assert.deepEqual(
      h.logs.filter((l) => l.includes("progress card")),
      ["progress card not collapsed: no answer within 3 s; the message goes out anyway"],
    );
  });

  it("a failed collapse is logged once and the reply still goes out", async () => {
    const h = harness();
    h.chat.failCollapse = true;
    const { q, sid } = await started(h, "e1", dm("q"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    assert.equal((await q.tool("reply", { text: "The answer." })).isError, false);
    await finish(h, q, sid);
    assert.deepEqual(h.chat.log, ["open", "close", "send"]);
    assert.deepEqual(
      h.logs.filter((l) => l.includes("progress card")),
      ["progress card lark:om_card1 not collapsed: card update refused"],
    );
  });

  it("bookkeeping never counts as work: a turn of only bookkeeping gets no card, however long", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("note that"));
    q.emit(
      assistant([
        { type: "tool_use", id: "b1", name: "mcp__fushi__session_note", input: { task: "x" } },
        { type: "tool_use", id: "b2", name: "TodoWrite", input: { todos: [] } },
        { type: "tool_use", id: "b3", name: "ToolSearch", input: { query: "select:Read" } },
        { type: "tool_use", id: "b4", name: "mcp__fushi__recall", input: { query: "x" } },
      ]),
    );
    await h.clock.advance(AFTER * 2);
    await q.tool("reply", { text: "Noted." });
    await finish(h, q, sid, "Noted.");
    await until(() => h.chat.sent.length === 1);
    await h.clock.advance(AFTER);
    assert.deepEqual(h.chat.log, ["send"], "the answer only");
  });

  it("the threshold runs from the message's arrival, not the first real tool call", async () => {
    const h = harness();
    // The message reached fushid 15 s before its turn started (a queue, a slow start).
    const arrivedAt = new Date(Date.now() - 15_000).toISOString();
    const { q } = await started(h, "e1", dm("why?", { arrivedAt }));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER - 15_000 - 1_000);
    assert.deepEqual(h.chat.log, [], "not yet: the message arrived less than the threshold ago");
    await h.clock.advance(2_000);
    await until(() => h.chat.log.includes("open"));
    assert.equal(activityOf(h.chat.cards[0]?.view), "Read file");
    assert.match(
      h.chat.cards[0]?.view?.activity ?? "",
      / · 1[56] s$/,
      "the elapsed time runs from the arrival (the harness wall clock)",
    );
  });

  it("a silent stretch counts: past the threshold, bookkeeping still opens nothing, the first real step does", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("think hard"));
    await h.clock.advance(AFTER + 1_000);
    q.emit(
      assistant([
        { type: "tool_use", id: "b1", name: "mcp__fushi__session_note", input: { task: "x" } },
        { type: "tool_use", id: "b2", name: "TodoWrite", input: { todos: [] } },
      ]),
    );
    await h.clock.advance(1_000);
    await settle();
    assert.deepEqual(h.chat.log, [], "thinking and bookkeeping never open a card");
    q.emit(readCall("t1"));
    await until(() => h.chat.log.includes("open"));
    assert.equal(activityOf(h.chat.cards[0]?.view), "Read file", "bookkeeping is no step");
  });

  it("a normal reply gets no card: short work, then the answer", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("why?"));
    q.emit(readCall("t1"), searchCall("t2"));
    await h.clock.advance(AFTER - 1);
    assert.equal((await q.tool("reply", { text: "Because." })).isError, false);
    await h.clock.advance(AFTER);
    assert.deepEqual(h.chat.log, ["send"]);
  });

  it("bookkeeping after a reply gets no new card, and nothing appears below the reply", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("dig in"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    await q.tool("reply", { text: "Found it." });
    q.emit(
      assistant([
        { type: "tool_use", id: "b1", name: "mcp__fushi__session_note", input: { task: "x" } },
        { type: "tool_use", id: "b2", name: "mcp__fushi__remember", input: { fact: "y" } },
      ]),
    );
    await h.clock.advance(AFTER * 2);
    await finish(h, q, sid);
    await h.clock.advance(AFTER);
    assert.deepEqual(h.chat.log, ["open", "close", "send"]);
  });

  it("sessions.show keeps every sanitised step per turn, bookkeeping included, across a restart", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("look"));
    q.emit(
      assistant([
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/srv/ZQX/secret.md" } },
        { type: "tool_use", id: "t2", name: "Bash", input: { command: "git log -5 /srv/ZQX" } },
        { type: "tool_use", id: "t3", name: "TodoWrite", input: { todos: [] } },
      ]),
      toolResult("t1", "contents"),
      toolResult("t2", "abc123 fix"),
      toolResult("t3", "ok"),
    );
    await q.tool("reply", { text: "Here." });
    await finish(h, q, sid);
    const steps = (d: Awaited<ReturnType<SessionManager["show"]>>) =>
      d.transcript.flatMap((e) => (e.step !== undefined ? [[e.name, e.step]] : []));
    const want = [
      ["Read", "Read file"],
      ["Bash", "git log"],
      ["TodoWrite", "TodoWrite"],
    ];
    assert.deepEqual(steps(await h.mgr.show(sid, 100)), want);
    assert.ok(
      (await h.mgr.show(sid, 100)).transcript.every((e) => e.step === undefined || e.role === "tool"),
      "only tool entries carry a step",
    );
    assert.doesNotMatch(JSON.stringify(steps(await h.mgr.show(sid, 100))), /ZQX/, "steps carry no arguments");
    const after = h.restart();
    assert.deepEqual(steps(await after.mgr.show(sid, 100)), want, "stored in the registry");
  });

  it("the live card has the owner's Stop: the click stops the session and the card collapses to Stopped", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("long job"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    const stop = h.chat.cards[0]?.stop;
    assert.ok(stop, "the live card carries a Stop token");
    assert.deepEqual([stop.purpose, stop.refId], ["stop", sid]);
    const acl = aclSchema(["lark"]).parse({ owner: { id: OWNER, tenantId: "lark:home" }, chats: [] });
    const clicks: unknown[] = [];
    const intake = new Intake({
      db: h.db,
      audit: h.audit,
      acl: () => acl,
      adapter: () => undefined,
      router: { route: () => {} },
      commands: {
        command: () => {},
        stopAll: () => {},
        startAll: () => {},
        nonOwnerClicks: () => {},
        cardClick: progressStopClicks(h.mgr, h.hub, (i) => clicks.push(i)),
        groupAdded: () => {},
        outsideMemberJoined: () => {},
        arrivedWhileAway: () => {},
      },
      approvals: { decide: () => {} },
    });
    const click = (actorId: string, tenantId: string) => ({
      type: "card_action" as const,
      dedupId: `click-${++k}`,
      receivedAt: AT,
      chatId: DM,
      messageId: "lark:om_card1",
      actorId,
      tenantId,
      value: { ...stop, choice: "stop" },
    });
    assert.equal(await intake.handle(click(ALICE, "lark:home")), "ignored");
    const ignored = h.db
      .prepare("SELECT actor, decision, reason FROM audit WHERE kind = 'chat.card_click'")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(ignored, [{ actor: ALICE, decision: "ignored", reason: "not-owner" }], "audited");
    assert.equal(getSession(h.db, sid)?.status, "active", "a non-owner's click changes nothing");
    assert.deepEqual(h.chat.log, ["open"]);
    assert.equal(await intake.handle(click(OWNER, "lark:home")), "accepted");
    await until(() => h.chat.log.includes("close"));
    assert.equal(getSession(h.db, sid)?.status, "stopped");
    const summary = h.chat.cards.find((c) => c.op === "close")?.summary;
    assert.match(summary?.line ?? "", /^✗ Stopped · read 1 file · \d+ s$/);
    assert.deepEqual(clicks, [], "a stop click goes nowhere else");
    assert.equal(await intake.handle(click(OWNER, "lark:home")), "rejected", "the token works once");
  });

  it("a refused reply in the owner's DM doesn't split the card; the reply that goes out does", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("show me"));
    q.emit(readCall("t1"));
    await h.clock.advance(AFTER);
    await until(() => h.chat.log.includes("open"));
    const blocked = await q.tool("reply", { text: "  " });
    assert.equal(blocked.isError, true);
    assert.deepEqual(h.chat.log, ["open"], "nothing went out: the card stays live");
    assert.equal((await q.tool("reply", { text: "It is set in the config module." })).isError, false);
    assert.deepEqual(h.chat.log, ["open", "close", "send"]);
  });
});
