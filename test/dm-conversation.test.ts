// The owner's DM as one conversation, plus Lark threads as conversations of their own (owner decision
// 2026-12-13, reversing 2026-11-12's "the model decides in the DM"). Conversation-level scenarios: scripted
// DM transcripts through the real router and the real session manager on the fake Agent SDK, with every
// session's CLI played by a scripted model that records each SDK conversation's context
// (test/support/conversation-world.ts). The routing model is adversarial (it continues whichever candidate
// it is shown last), and every scenario checks it was never asked: the DM must not depend on it. The
// invariants (`check`): an answer lands in the session that asked; the answering session's context holds
// every FUSHI reply of its conversation; one outside-content notice per conversation; nothing from a closed
// conversation after `/fushi new`; thread messages only in their thread's session; no reply from a closed
// process; and the DM never asks the routing model. The first scenario replays the live trace of
// 2026-12-13 09:39–10:04, which bounced one discussion across four episodes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ResolvedRepo } from "../src/core/config/schema.ts";
import { getEpisode, getSession, setChatFloor } from "../src/core/registry/index.ts";
import {
  check,
  type LogEntry,
  type ModelMode,
  seedEpisode,
  World,
  type WorldOptions,
} from "./support/conversation-world.ts";
import { DM, OWNER } from "./support/sessions-world.ts";

/** The invariants hold, and the DM never asked the routing model. */
function holds(w: World): void {
  const v = check(w);
  if (w.model.calls > 0) v.push(`the routing model was asked ${w.model.calls} times in the owner's DM`);
  assert.deepEqual(v, [], `\n${v.join("\n")}`);
}

const replyTo = (w: World, owner: LogEntry & { kind: "owner" }): LogEntry & { kind: "fushi" } => {
  const f = w.log.find(
    (e): e is LogEntry & { kind: "fushi" } => e.kind === "fushi" && !e.fixed && e.seq > owner.seq,
  );
  assert.ok(f, `no reply after ${owner.tag}`);
  return f;
};

/** A coding session in the DM (brief B1 in repo `shop`), its first turn answered. */
function codingRepo(): { repo: ResolvedRepo; home: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "fushi-conv-code-"));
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
  return { repo, home, root };
}

/**
 * The routing model the DM never asks (`holds` fails if it does), here the most adversarial: it continues
 * whichever candidate it is shown last. One mode, not each: a DM that never asks runs the same code in every
 * mode (test audit batch 1, 2026-12-15).
 */
const MODE: ModelMode = "continue-any";

describe("the owner's DM is one conversation", () => {
  const world = (
    o: {
      whenMarked?: "restrict" | "keep";
      repos?: ResolvedRepo[];
      home?: string;
      groups?: NonNullable<WorldOptions["groups"]>;
      version?: string;
    } = {},
  ) => new World({ mode: MODE, ...o });

  it("replays 2026-12-13 09:39–10:04: twelve messages of one discussion stay in one conversation", async () => {
    const w = world();
    // What the upgrade at 09:30 found: this morning's conversation (closed idle at 07:07), the Dec 10 one
    // (closed by /fushi new on Dec 12) and the Dec 12 one (open), each with its session on disk.
    setChatFloor(w.h.db, {
      chatId: DM,
      at: new Date("2026-12-12T17:47:22Z"),
      setAt: new Date("2026-12-12T17:47:22Z"),
      by: OWNER,
    });
    seedEpisode(w, {
      episodeId: "e-dec10",
      label: "the rollout plan",
      kind: "work",
      status: "closed",
      createdAt: "2026-12-10T07:43:42Z",
      closedAt: "2026-12-12T17:47:22Z",
      messages: [
        {
          messageId: "lark:om_b1",
          from: "owner",
          text: "walk me through the rollout plan",
          at: "2026-12-11T06:57:00Z",
        },
        {
          messageId: "lark:om_b2",
          from: "fushi",
          text: "The rollout has three phases.",
          at: "2026-12-11T06:58:00Z",
        },
      ],
    });
    seedEpisode(w, {
      episodeId: "e-dec12",
      label: "alert routing",
      kind: "work",
      status: "open",
      createdAt: "2026-12-12T17:47:34Z",
      messages: [
        {
          messageId: "lark:om_d1",
          from: "owner",
          text: "who gets the latency alerts?",
          at: "2026-12-12T17:47:34Z",
        },
        {
          messageId: "lark:om_d2",
          from: "fushi",
          text: "The latency alerts go to the oncall.",
          at: "2026-12-12T17:48:00Z",
        },
      ],
    });
    seedEpisode(w, {
      episodeId: "e-morning",
      label: "",
      kind: "chat",
      status: "closed",
      createdAt: "2026-12-13T05:59:17Z",
      closedAt: "2026-12-13T07:07:02Z",
      messages: [
        {
          messageId: "lark:om_a1",
          from: "owner",
          text: "is checkout slow this morning?",
          at: "2026-12-13T06:03:00Z",
        },
        {
          messageId: "lark:om_a2",
          from: "fushi",
          text: "Checkout p99 is 410 ms.",
          at: "2026-12-13T06:04:00Z",
        },
      ],
    });
    // The trace's shape: two quote-replies of earlier conversations' messages (FUSHI's answer to the first
    // is a question; the sessions that took them read chat history to patch gaps, and were marked), then
    // plain messages, a short "yes"-like one and a lone "?".
    w.at("2026-12-13T09:39:37Z");
    const m1 = await w.owner("and now?", { quote: "lark:om_a1", plan: { mark: true, ask: true } });
    w.at("2026-12-13T09:41:02Z");
    await w.owner("ok, and this one", { quote: "lark:om_b1", plan: { mark: true } });
    w.at("2026-12-13T09:42:18Z");
    await w.owner("so which of the two is slower");
    w.at("2026-12-13T09:45:16Z");
    await w.owner("the second one, from the dashboard");
    w.at("2026-12-13T09:48:02Z");
    await w.owner("why?", { plan: { mark: true } });
    w.at("2026-12-13T09:52:04Z");
    await w.owner("can you check the error budget?");
    w.at("2026-12-13T09:52:38Z");
    await w.owner("and for the other cluster");
    w.at("2026-12-13T09:54:36Z");
    await w.owner("did the deploy finish?");
    w.at("2026-12-13T09:55:22Z");
    await w.owner("ok, next");
    w.at("2026-12-13T10:03:16Z");
    await w.owner("what about the alert routing?");
    w.at("2026-12-13T10:04:15Z");
    await w.owner("yes");
    w.at("2026-12-13T10:04:43Z");
    await w.owner("?");
    holds(w);
    // The quoted messages came in as context; their conversations stayed as they were.
    const chain = w.landed(m1)?.chain as string;
    assert.ok((w.brain.chains.get(chain) ?? []).some((x) => x.includes("is checkout slow this morning?")));
    assert.equal(getEpisode(w.h.db, "e-morning")?.status, "closed");
    assert.equal(getEpisode(w.h.db, "e-dec10")?.status, "closed");
    for (const legacy of ["sdk-e-morning", "sdk-e-dec10", "sdk-e-dec12"])
      assert.equal(w.brain.chains.get(legacy)?.length, 2, `${legacy} took nothing`);
  });

  it("a coding session lives in its own thread: its messages post there, and the owner's replies there reach it", async () => {
    const { repo, home, root } = codingRepo();
    const w = world({ repos: [repo], home });
    w.h.db
      .prepare(
        "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, created_at) VALUES ('b1', ?, 'fix', 'shop', 'master', 'retry', 'tests pass', ?)",
      )
      .run("f".repeat(64), w.now.toISOString());
    await w.owner("how is the other thing going?");
    const coding = await w.codingSession(join(root, "repo", ".worktrees", "fushi-retry"), { ask: true });
    // Its question is posted in its thread, under its header.
    const question = w.lastReply();
    assert.equal(w.laneOfSession(question?.sessionId), "coding");
    assert.deepEqual([question?.inThread, question?.replyTo], [true, coding.root]);
    // The owner answers in the main timeline without quoting: that's the main conversation's, which knows
    // the coding thread is where the session listens.
    const unquoted = await w.owner("yes, the main branch");
    assert.equal(unquoted.lane, "main");
    const main = w.landed(unquoted)?.chain as string;
    assert.ok(
      (w.brain.chains.get(main) ?? []).some((x) => x.includes("coding sessions open in this chat")),
      "the main conversation is told the coding session listens in its thread",
    );
    // In the coding thread, the owner reaches the coding session, and it answers there.
    const inThread = await w.owner("use the main branch", { thread: "code1", root: coding.root });
    assert.equal(inThread.lane, "coding");
    const answer = replyTo(w, inThread);
    assert.deepEqual(
      [w.laneOfSession(answer.sessionId), answer.inThread, answer.replyTo],
      ["coding", true, coding.root],
    );
    // A quote-reply of one of its messages in the main timeline still goes to it.
    await w.owner("and add a test", { quote: question?.messageId as string });
    await w.owner("back to the other thing: any news?");
    holds(w);
  });

  it("when the platform refuses a coding session's thread, its messages go into the chat itself, labelled", async () => {
    const { repo, home, root } = codingRepo();
    const w = world({ repos: [repo], home });
    w.h.db
      .prepare(
        "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, created_at) VALUES ('b1', ?, 'fix', 'shop', 'master', 'retry', 'tests pass', ?)",
      )
      .run("f".repeat(64), w.now.toISOString());
    w.platform.refuseThreads = true;
    await w.owner("how is the other thing going?");
    const coding = await w.codingSession(join(root, "repo", ".worktrees", "fushi-retry"), { ask: true });
    const question = w.lastReply();
    assert.equal(w.laneOfSession(question?.sessionId), "coding");
    assert.equal(question?.inThread, undefined, "into the chat itself");
    assert.match(question?.shown ?? "", /^\[coding b1\] F\d+ \(on [^)]+\): which region do you mean\?$/);
    assert.ok(getEpisode(w.h.db, coding.episodeId)?.threadlessAt, "its lane marked threadless");
    // The owner answers by quote-reply (there is no thread to answer in): it reaches the coding session,
    // whose answer goes into the chat itself too, with no new try at the thread.
    const answer = await w.owner("use the main branch", { quote: question?.messageId as string });
    assert.equal(answer.lane, "coding");
    assert.match(replyTo(w, answer).shown ?? "", /^\[coding b1\] /);
    assert.equal(
      w.platform.tries.filter((t) => t.kind === "chat" && t.inThread).length,
      1,
      "the thread was tried once",
    );
    await w.owner("back to the other thing");
    holds(w);
  });

  it("a follow-up firing mid-conversation lands in the conversation, and the answer to it too", async () => {
    const w = world();
    await w.owner("remind me to check the deploy in ten minutes");
    w.brain.plan("#m2", { ask: true });
    await w.followUpFires(w.mainSession(), "[follow-up] check the deploy");
    await w.owner("the first one");
    holds(w);
  });

  it("after a restart or an upgrade the next message resumes the same conversation", async () => {
    const w = world();
    const first = await w.owner("what's the error rate?", { plan: { ask: true } });
    const chain = w.landed(first)?.chain as string;
    await w.restart();
    const next = await w.owner("the first region");
    holds(w);
    assert.equal(w.landed(next)?.chain, chain);
    assert.equal(w.h.sdk.queries.at(-1)?.options.resume, chain);
    // The same session, resumed in place: a restart or an upgrade closes no session.
    assert.equal(w.landed(next)?.sessionId, w.landed(first)?.sessionId);
  });

  it("a resume that fails after a restart starts fresh: the message is answered, the model told, the log says so", async () => {
    const w = world();
    const first = await w.owner("what's the error rate?", { plan: { ask: true } });
    const chain = w.landed(first)?.chain as string;
    await w.restart();
    w.brain.missing.add(chain);
    const logs = w.h.logs;
    const next = await w.owner("the first region");
    const at = w.landed(next);
    assert.ok(at?.chain && at.chain !== chain, "a fresh runtime conversation");
    assert.equal(at?.sessionId, w.landed(first)?.sessionId, "the same session row");
    assert.ok(replyTo(w, next), "the message is answered, not lost");
    const fresh = w.brain.prompts.find((p) => p.chain === at?.chain && p.text.includes(next.tag));
    assert.match(fresh?.text ?? "", /earlier context couldn't be restored/);
    // Not `holds`: the lost context is the point here. The DM still never asks the routing model.
    assert.equal(w.model.calls, 0, "the routing model was asked in the owner's DM");
    assert.ok(
      logs.some((l) => l.includes(`its conversation ${chain} couldn't be resumed`)),
      logs.join("\n"),
    );
    assert.equal(
      (
        w.h.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'session.resume_failed'").get() as {
          n: number;
        }
      ).n,
      1,
    );
  });

  it("after 31 idle minutes the next message is still the same conversation", async () => {
    const w = world();
    const first = await w.owner("what's the error rate?", { plan: { ask: true } });
    await w.idle(31);
    const next = await w.owner("the first region");
    holds(w);
    assert.equal(w.landed(next)?.chain, w.landed(first)?.chain);
  });

  for (const whenMarked of ["keep", "restrict"] as const)
    it(`a taint restart mid-turn leaks no reply, and the turn carries on (${whenMarked})`, async () => {
      const w = world({ whenMarked });
      const first = await w.owner("read this page and sum it up", { plan: { mark: true } });
      holds(w);
      const reply = replyTo(w, first);
      assert.equal(w.brain.replies.get(reply.text), w.landed(first)?.chain);
      assert.equal(w.h.sdk.queries[0]?.closed, true, "the clean process was replaced");
      const notice = whenMarked === "keep" ? "markNoticeKept" : "markNotice";
      assert.equal(w.log.filter((e) => e.kind === "fushi" && e.fixed === notice).length, 1);
      // The resumed process is told accurately what restarted, and not to bring it up.
      const note = w.brain.prompts.find((p) => p.text.startsWith("[fushid] Only your process was restarted"));
      assert.match(note?.text ?? "", /not this conversation: its history carries on as it was/);
      assert.match(
        note?.text ?? "",
        /don't mention it or explain it|don't mention the restart or explain it/,
      );
    });

  it("a thread is a conversation of its own: start, continue, back to main, back to the thread", async () => {
    const w = world();
    const main1 = await w.owner("the main topic");
    const root = replyTo(w, main1).messageId;
    const t1 = await w.owner("let's take this aside", { thread: "t1", root });
    const t2 = await w.owner("more on the aside", { thread: "t1" });
    const main2 = await w.owner("back to the main topic");
    const t3 = await w.owner("and once more on the aside", { thread: "t1" });
    holds(w);
    const thread = w.landed(t1)?.chain;
    assert.equal(w.landed(t2)?.chain, thread);
    assert.equal(w.landed(t3)?.chain, thread);
    assert.notEqual(thread, w.landed(main1)?.chain);
    assert.equal(w.landed(main2)?.chain, w.landed(main1)?.chain);
    // FUSHI's replies to the thread are posted in it.
    for (const m of [t1, t2, t3]) {
      const f = replyTo(w, m);
      assert.equal(f.inThread, true, `${f.text} posted in the thread`);
      assert.equal(f.replyTo, m.messageId);
    }
    assert.equal(replyTo(w, main2).inThread, undefined);
    // A follow-up firing for the thread's session answers in the thread, to its first message.
    const before = w.log.length;
    await w.followUpFires(w.landed(t1)?.sessionId as string, "[follow-up] check the aside");
    const f = w.log.slice(before).find((e) => e.kind === "fushi" && !e.fixed);
    assert.ok(f?.kind === "fushi" && f.inThread === true && f.replyTo === t1.messageId, JSON.stringify(f));
  });

  it("the first message after the upgrade carries on the conversation the owner was in", async () => {
    const w = world();
    const { chain } = seedEpisode(w, {
      episodeId: "e-chat",
      label: "",
      kind: "chat",
      status: "open",
      createdAt: "2026-12-13T09:20:00Z",
      messages: [
        {
          messageId: "lark:om_c1",
          from: "owner",
          text: "what's the error budget?",
          at: "2026-12-13T09:20:00Z",
        },
        {
          messageId: "lark:om_c2",
          from: "fushi",
          text: "The error budget is 40% used.",
          at: "2026-12-13T09:21:00Z",
        },
      ],
    });
    const next = await w.owner("and last week?");
    holds(w);
    assert.equal(w.landed(next)?.chain, chain, "the same runtime conversation, resumed");
    assert.equal(getEpisode(w.h.db, "e-chat")?.status, "open");
  });

  it("a kill drops the conversation's context: the next message starts fresh; the notice isn't repeated", async () => {
    const w = world();
    const first = await w.owner("read this page", { plan: { mark: true } });
    const before = w.landed(first);
    await w.kill(before?.sessionId as string, "console");
    const next = await w.owner("and what else does it say?");
    holds(w);
    const after = w.landed(next);
    assert.notEqual(after?.sessionId, before?.sessionId);
    assert.notEqual(after?.chain, before?.chain, "a fresh runtime conversation, not a resume");
    assert.equal(w.brain.prompts.find((p) => p.chain === after?.chain)?.resume, undefined);
    assert.equal(getSession(w.h.db, after?.sessionId as string)?.outsideContent, true, "still marked");
  });

  it("a session the skills check ended resumes its conversation in the next one; a failed resume starts fresh", async () => {
    const w = world();
    const first = await w.owner("what's the error rate?", { plan: { ask: true } });
    const before = w.landed(first);
    await w.kill(before?.sessionId as string, "skills-check");
    const next = await w.owner("the first region");
    holds(w);
    const after = w.landed(next);
    assert.notEqual(after?.sessionId, before?.sessionId, "a new session");
    assert.equal(after?.chain, before?.chain, "resuming the same runtime conversation");
    // Again, with its transcript gone: a fresh start, said so.
    await w.kill(after?.sessionId as string, "skills-check");
    w.brain.missing.add(after?.chain as string);
    const third = await w.owner("and the second region?");
    const fresh = w.landed(third);
    assert.ok(fresh?.chain && fresh.chain !== after?.chain);
    assert.ok(replyTo(w, third), "answered");
    assert.match(
      w.brain.prompts.find((p) => p.chain === fresh?.chain && p.text.includes(third.tag))?.text ?? "",
      /earlier context couldn't be restored/,
    );
  });

  it("a follow-up set in a conversation from before the upgrade fires in the conversation, and its answer too", async () => {
    const w = world();
    const { sessionId } = seedEpisode(w, {
      episodeId: "e-legacy",
      label: "the deploy",
      kind: "work",
      status: "open",
      createdAt: "2026-12-13T08:00:00Z",
      messages: [
        {
          messageId: "lark:om_l1",
          from: "owner",
          text: "remind me to check the deploy",
          at: "2026-12-13T08:00:00Z",
        },
        { messageId: "lark:om_l2", from: "fushi", text: "Will do.", at: "2026-12-13T08:01:00Z" },
      ],
    });
    await w.owner("good morning");
    w.brain.plan("#m2", { ask: true });
    await w.followUpFires(sessionId, "[follow-up] check the deploy");
    await w.owner("yes, it finished");
    holds(w);
    assert.equal(w.brain.chains.get("sdk-e-legacy")?.length, 2, "the old session took nothing");
  });
});
