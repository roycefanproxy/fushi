// The owner's DM as one conversation, plus Lark threads as conversations of their own (owner decision
// 2026-12-13, reversing 2026-11-12's "the model decides in the DM"). Conversation-level scenarios: scripted
// DM transcripts through the real router and the real session manager on the fake Agent SDK, with every
// session's CLI played by a scripted model that records each SDK conversation's context
// (test/support/conversation-world.ts). Each scenario runs three times, the routing model answering "new",
// continuing whichever candidate it is shown last, or timing out: the DM must not depend on it. The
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
import { aclSchema, type ResolvedRepo } from "../src/core/config/schema.ts";
import { type GroupRow, getEpisode, getSession, setChatFloor } from "../src/core/registry/index.ts";
import { fixedText } from "../src/core/replychecks/fixed.ts";
import { unknownLinksReason } from "../src/core/replychecks/path.ts";
import { type GroupEntry, groupEntries, groupNote } from "../src/core/sessions/groups.ts";
import { upgradeNote } from "../src/core/sessions/manager-types.ts";
import {
  check,
  type LogEntry,
  MODEL_MODES,
  type ModelMode,
  seedEpisode,
  World,
  type WorldOptions,
} from "./support/conversation-world.ts";
import { DM, OWNER } from "./support/sessions-world.ts";

/** The group of the 2026-12-14 replay, allowed as team with the short name `alpha`. */
const TEAM = "lark:oc_team";
const GROUPS_ACL = aclSchema(["lark"]).parse({
  owner: { id: OWNER, tenantId: "lark:tenant" },
  chats: [{ id: TEAM, kind: "team", mode: "mention", answer: "everyone", handle: "alpha" }],
});
const groupRow = (chatId: string, name: string, status: GroupRow["status"]): GroupRow => ({
  chatId,
  status,
  name,
  addedBy: undefined,
  addedAt: "2026-12-14T15:55:23.000Z",
  outsideMembers: 0,
  updatedAt: "2026-12-14T15:55:33.000Z",
  decidedBy: undefined,
});
const DOC_LINK = "https://docs.example.org/d/AbC123";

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

for (const mode of MODEL_MODES) {
  describe(`the owner's DM is one conversation (routing model: ${mode})`, () => {
    const world = (
      o: {
        whenMarked?: "restrict" | "keep";
        repos?: ResolvedRepo[];
        home?: string;
        groups?: NonNullable<WorldOptions["groups"]>;
        version?: string;
      } = {},
    ) => new World({ mode: mode as ModelMode, ...o });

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

    for (const whenMarked of ["keep", "restrict"] as const)
      it(`a quote of an old message is context, never navigation (${whenMarked})`, async () => {
        const w = world({ whenMarked });
        seedEpisode(w, {
          episodeId: "e-tuesday",
          label: "cache settings",
          kind: "work",
          status: "closed",
          createdAt: "2026-12-08T10:00:00Z",
          closedAt: "2026-12-09T10:00:00Z",
          messages: [
            {
              messageId: "lark:om_x1",
              from: "owner",
              text: "what's the cache TTL?",
              at: "2026-12-08T10:00:00Z",
            },
            {
              messageId: "lark:om_x2",
              from: "fushi",
              text: "The cache TTL is 5 minutes.",
              at: "2026-12-08T10:01:00Z",
            },
          ],
        });
        const first = await w.owner("quick question about caching");
        const quote = await w.owner("is this still true?", { quote: "lark:om_x2" });
        const chain = w.landed(quote)?.chain as string;
        assert.equal(chain, w.landed(first)?.chain, "the same conversation");
        assert.ok((w.brain.chains.get(chain) ?? []).some((x) => x.includes("The cache TTL is 5 minutes.")));
        assert.equal(getEpisode(w.h.db, "e-tuesday")?.status, "closed", "never reopened");
        assert.equal(w.brain.chains.get("sdk-e-tuesday")?.length, 2, "its session took nothing");
        // After /fushi new: a quote of a message from before it is context under keep, and dropped (with
        // FUSHI's fixed line) under restrict; a quote of one from after it is context in both.
        await w.fushiNew();
        const old = await w.owner("and this?", { quote: "lark:om_x2" });
        const after = w.landed(old)?.chain as string;
        assert.notEqual(after, chain, "a new conversation after /fushi new");
        const sees = (x: string) => (w.brain.chains.get(after) ?? []).some((y) => y.includes(x));
        assert.equal(sees("The cache TTL is 5 minutes."), whenMarked === "keep");
        assert.equal(
          w.routerChat.sent.some((s) => s.text === fixedText("quoteBeforeNew").text),
          whenMarked === "restrict",
        );
        await w.owner("one more", { quote: replyTo(w, old).messageId });
        assert.ok(sees(replyTo(w, old).text));
        holds(w);
      });

    it(`"yes" and "what?" right after FUSHI's question go to the session that asked`, async () => {
      const w = world();
      for (const [id, label] of [
        ["e-a", "the checkout errors"],
        ["e-b", "the MR review"],
      ] as const)
        seedEpisode(w, {
          episodeId: id,
          label,
          kind: "work",
          status: "open",
          createdAt: "2026-12-13T08:00:00Z",
          messages: [
            {
              messageId: `lark:om_${id}1`,
              from: "owner",
              text: `about ${label}`,
              at: "2026-12-13T08:00:00Z",
            },
            {
              messageId: `lark:om_${id}2`,
              from: "fushi",
              text: `On ${label}: ok.`,
              at: "2026-12-13T08:01:00Z",
            },
          ],
        });
      await w.owner("can you look at the deploy for the payments page", { plan: { ask: true } });
      await w.owner("yes", { plan: { ask: true } });
      await w.owner("what?");
      holds(w);
    });

    it("a message sent while a turn runs reaches that turn at its next step", async () => {
      const w = world();
      const first = await w.owner("check the build logs", { plan: { slow: "g1" }, wait: false });
      await w.until(() => w.brain.waiting("g1"));
      const second = await w.owner("also the test logs", { wait: false });
      if (second.result?.kind === "continue" || second.result?.kind === "new")
        assert.equal(second.result.delivered, "followup");
      else assert.fail(`not delivered: ${JSON.stringify(second.result)}`);
      w.brain.release("g1");
      await w.quiet();
      holds(w);
      const chain = w.landed(first)?.chain as string;
      const ctx = w.brain.chains.get(chain) ?? [];
      const followup = ctx.findIndex(
        (x) => x.startsWith("U: [fushid] follow-up from") && x.includes(second.tag),
      );
      const answer = ctx.findIndex((x) => x.startsWith("F: "));
      assert.ok(followup > 0 && followup < answer, ctx.join("\n"));
    });

    it("replays 2026-12-14 15:55–15:56: a group allowed a minute before, then 'tell the group…' posts on the owner's tap", async () => {
      // The live config is keep. 15:55:23 FUSHI was added to the group, 15:55:33 the owner tapped allow_team:
      // fushid's lines for the DM's main conversation, as the owner commands send them (src/daemon/compose.ts).
      const groups = { acl: GROUPS_ACL, rows: [groupRow(TEAM, "Team Alpha", "allowed")] };
      const w = world({ whenMarked: "keep", groups });
      const alpha = groupEntries(groups.acl, groups.rows)[0] as GroupEntry;
      w.h.mgr.noteMain(groupNote("added", { ...alpha, status: "undecided" }, true));
      w.h.mgr.noteMain(groupNote("allowed", alpha, true));
      // 15:56: the owner asks; the conversation has read outside content (a page), as the live one had.
      const text = `The doc was updated: ${DOC_LINK}`;
      const ask = await w.owner(`tell the group that doc was updated ${DOC_LINK}`, {
        plan: { mark: true, post: { group: "Team Alpha", text } },
        wait: false,
      });
      // One card: the group and the exact text, saying first that the chat read outside content.
      await w.until(() => w.h.approvals.pending().length === 1);
      const [card] = w.h.approvals.pending();
      assert.equal(card?.action.kind, "group_post");
      assert.equal(card?.action.detail, `To: "Team Alpha" (short name alpha)\n\n${text}`);
      assert.equal(card?.outsideContent, true);
      assert.equal(w.log.filter((e) => e.kind === "group").length, 0, "nothing posted before the tap");
      w.h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "approve", "chat", OWNER);
      await w.quiet();
      // The tap posted exactly the card's text to that group, once, and the session answered the owner.
      assert.deepEqual(w.brain.posts, [`posted ${JSON.stringify({ group: TEAM, text })}`]);
      assert.deepEqual(
        w.log.flatMap((e) => (e.kind === "group" ? [[e.chatId, e.text]] : [])),
        [[TEAM, text]],
      );
      holds(w);
      // Its context: both of fushid's lines, and the listing it checked before posting.
      const ctx = w.brain.chains.get(w.landed(ask)?.chain as string) ?? [];
      const turn = ctx.find((x) => x.startsWith("U: ") && x.includes(ask.tag)) ?? "";
      assert.ok(turn.includes(`[fushid] ${groupNote("allowed", alpha, true)}`), turn);
      assert.ok(turn.includes(`FUSHI was just added to a group (${TEAM})`), turn);
      assert.ok(!turn.includes("Team Alpha") && !turn.includes("alpha"), "the notes name no group");
      assert.ok(
        ctx.some(
          (x) => x.startsWith("T: ") && x.includes(`${TEAM} · "Team Alpha" (short name alpha) · allowed`),
        ),
        ctx.join("\n"),
      );
      assert.ok(!ctx.some((x) => /can't post|outside-content block/.test(x)));
    });

    it("replays 2026-12-14 17:39–17:46 fixed: a post with a link nobody confirmed is refused before the card; pasted, it posts live", async () => {
      const groups = { acl: GROUPS_ACL, rows: [groupRow(TEAM, "Team Alpha", "allowed")] };
      const w = world({ whenMarked: "keep", groups });
      const text = `Doc link: ${DOC_LINK}`;
      // 17:43: "post the doc link": the conversation read outside content, and no one confirmed the link here.
      const ask = await w.owner("post the doc link to the group", {
        plan: { mark: true, post: { group: "Team Alpha", text } },
      });
      assert.deepEqual(w.brain.posts, [`deny ${unknownLinksReason([DOC_LINK])}`]);
      assert.equal(w.h.approvals.pending().length, 0, "no card");
      assert.equal(w.log.filter((e) => e.kind === "group").length, 0, "nothing posted");
      assert.ok(!w.log.some((e) => (e.kind === "fushi" || e.kind === "group") && e.text.includes("hxxp")));
      // The owner pastes it: the post goes on the card with the link live, and out so on the tap.
      const paste = await w.owner(`here it is ${DOC_LINK}`, {
        plan: { post: { group: "Team Alpha", text } },
        wait: false,
      });
      await w.until(() => w.h.approvals.pending().length === 1);
      const [card] = w.h.approvals.pending();
      assert.equal(card?.action.detail, `To: "Team Alpha" (short name alpha)\n\n${text}`);
      w.h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "approve", "chat", OWNER);
      await w.quiet();
      assert.deepEqual(
        w.log.flatMap((e) => (e.kind === "group" ? [[e.chatId, e.text]] : [])),
        [[TEAM, text]],
      );
      assert.equal(w.landed(paste)?.sessionId, w.landed(ask)?.sessionId, "one conversation");
      holds(w);
    });

    it("replays 2026-12-13 → 12-14: the doc link pasted before links were kept, then an upgrade; the post goes out live and the session hears of the upgrade", async () => {
      const groups = { acl: GROUPS_ACL, rows: [groupRow(TEAM, "Team Alpha", "allowed")] };
      const w = world({ whenMarked: "keep", groups, version: "v0.3.43" });
      // 2026-12-13: the owner pastes the doc link. That release kept no links for the conversation.
      const pasted = await w.owner(`the plan doc is ${DOC_LINK}`);
      const sid = w.landed(pasted)?.sessionId as string;
      w.h.db.prepare("DELETE FROM session_links WHERE session_id = ?").run(sid);
      // FUSHI is upgraded overnight.
      w.at("2026-12-14T09:39:00.000Z");
      w.version = "v0.3.44";
      await w.restart();
      // 17:39: "post the doc link"; the conversation has read outside content, as the live one had.
      const text = `Doc link: ${DOC_LINK}`;
      const ask = await w.owner("post the doc link to the group", {
        plan: { mark: true, post: { group: "Team Alpha", text } },
        wait: false,
      });
      await w.until(() => w.h.approvals.pending().length === 1);
      const [card] = w.h.approvals.pending();
      assert.equal(card?.action.detail, `To: "Team Alpha" (short name alpha)\n\n${text}`, "live on the card");
      w.h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "approve", "chat", OWNER);
      await w.quiet();
      assert.deepEqual(
        w.log.flatMap((e) => (e.kind === "group" ? [[e.chatId, e.text]] : [])),
        [[TEAM, text]],
      );
      assert.equal(w.landed(ask)?.sessionId, sid, "the same conversation, resumed");
      // Its turn was told of the upgrade, with both releases.
      const ctx = w.brain.chains.get(w.landed(ask)?.chain as string) ?? [];
      const turn = ctx.find((x) => x.startsWith("U: ") && x.includes(ask.tag)) ?? "";
      assert.ok(turn.includes(`[fushid] ${upgradeNote("v0.3.43", "v0.3.44")}`), turn);
      holds(w);
    });

    it("a pending approval card plus an unrelated message: the card stays, the message waits for it, then joins", async () => {
      const w = world();
      const first = await w.owner("clean up the old build folder", { plan: { risky: true }, wait: false });
      await w.until(() => {
        const at = w.h.mgr.running()[0]?.sessionId;
        return at !== undefined && getSession(w.h.db, at)?.turn === "waiting_approval";
      });
      const second = await w.owner("unrelated: what's on my calendar today?", { wait: false });
      const third = await w.owner("and the weather?", { wait: false });
      await w.settled();
      // The owner hears once, for this held burst, that their messages wait behind the card.
      const held = () =>
        w.log.filter(
          (e): e is LogEntry & { kind: "fushi" } => e.kind === "fushi" && e.fixed === "heldForCard",
        );
      assert.deepEqual(
        held().map((e) => e.text),
        ["Waiting on the card above. I'll get to this after you tap it."],
        "once per held burst",
      );
      // Owner decision 2026-12-13: the message denies nothing; the card waits for the owner's tap.
      const pending = w.h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
      assert.equal(pending.length, 1, "the card stays");
      assert.deepEqual(w.brain.risky, [], "the call still waits");
      const chain = w.landed(first)?.chain as string;
      assert.ok(
        !(w.brain.chains.get(chain) ?? []).some((x) => x.includes(second.tag)),
        "the message waits too",
      );
      const a = pending[0];
      w.h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
      await w.quiet();
      holds(w);
      assert.deepEqual(w.brain.risky, ["allow"]);
      // Delivered once the card was decided, into the same turn, before its answer.
      const ctx = w.brain.chains.get(chain) ?? [];
      const message = ctx.findIndex(
        (x) => x.startsWith("U: [fushid] follow-up from") && x.includes(second.tag),
      );
      const answer = ctx.findIndex((x) => x.startsWith("F: "));
      assert.ok(message > 0 && message < answer, ctx.join("\n"));
      assert.ok(
        ctx.some((x) => x.includes(third.tag)),
        "the burst's other message too",
      );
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
        const note = w.brain.prompts.find((p) =>
          p.text.startsWith("[fushid] Only your process was restarted"),
        );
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

    for (const whenMarked of ["keep", "restrict"] as const)
      it(`/fushi new ends the main conversation (marked or not); a thread carries on (${whenMarked})`, async () => {
        const w = world({ whenMarked });
        const a = await w.owner("first conversation");
        const t1 = await w.owner("an aside", { thread: "t9", root: replyTo(w, a).messageId });
        await w.fushiNew();
        const b = await w.owner("a fresh start");
        const t2 = await w.owner("the aside again", { thread: "t9" });
        holds(w);
        assert.notEqual(w.landed(b)?.chain, w.landed(a)?.chain);
        assert.equal(w.landed(t2)?.chain, w.landed(t1)?.chain);
        // The thread's own start, from before /fushi new, is no quote to drop.
        assert.ok(!w.routerChat.sent.some((x) => x.text === fixedText("quoteBeforeNew").text));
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
}
