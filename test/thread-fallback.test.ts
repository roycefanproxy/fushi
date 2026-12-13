// A side lane that can't have its thread (owner decision 2026-12-13): each coding session (and a job run
// posting in the owner's DM) lives in its own thread, which rests on the platform taking a reply in a thread
// in a one-to-one chat. When the platform refuses one, the outbox posts the message in the chat itself,
// labelled with its lane in FUSHI's own words (`[coding B1] …`), marks the lane threadless so nothing tries
// its thread again, and audits it; a progress card opens in the chat itself the same way. The coding desk's
// own lines go through the real `codingDmLine` (src/daemon/coding-lines.ts), as fushid wires it.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { OutboundMessage, SendTarget } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  chatMessage,
  createEpisode,
  type Db,
  getEpisode,
  insertSession,
  recordChatMessage,
} from "../src/core/registry/index.ts";
import { fixedText } from "../src/core/replychecks/fixed.ts";
import { Outbox, outboxChatPort } from "../src/core/replychecks/outbox.ts";
import { codingDmLine } from "../src/daemon/coding-lines.ts";
import { migratedRegistry } from "./support/registry.ts";

const DM = "lark:oc_dm";
const ROOT = "lark:om_hdr";
const T0 = new Date("2026-12-13T10:00:00Z");

/** The platform side: each send's target and text, refusing a thread while `refuse` is on. */
class Platform {
  readonly sends: Array<{ target: SendTarget; text: string; form: string }> = [];
  refuse = false;
  #n = 0;
  async send(target: SendTarget, message: OutboundMessage) {
    this.sends.push({ target, form: message.form, text: message.form === "text" ? message.text : "" });
    if (this.refuse && target.kind === "chat" && target.inThread)
      return { ok: false as const, reason: "thread-refused: Lark code 230071 (no reply in thread here)" };
    return { ok: true as const, sent: { chatId: DM, messageId: `lark:om_s${++this.#n}` } };
  }
  async edit(chatId: string, messageId: string) {
    return { ok: true as const, sent: { chatId, messageId } };
  }
}

/** A coding session's lane in the DM: its episode (header `ROOT`) and its session (brief B1). */
function world() {
  const db: Db = migratedRegistry(
    join(mkdtempSync(join(tmpdir(), "fushi-thread-")), "registry", "fushi.sqlite"),
  );
  const audit = new AuditLog(db);
  const logs: string[] = [];
  const platform = new Platform();
  const outbox = new Outbox({
    db,
    out: platform,
    audit,
    resendWithinMs: () => 3_600_000,
    setTimer: (fn) => setImmediate(fn),
    log: (m) => logs.push(m),
    now: () => T0,
  });
  db.prepare(
    "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, created_at) VALUES ('B1', ?, 'fix', 'shop', 'master', 'retry', 'tests pass', ?)",
  ).run("f".repeat(64), T0.toISOString());
  createEpisode(db, {
    episodeId: "c1",
    chatId: DM,
    label: "Coding: retry",
    origin: "coding",
    rootMessageId: ROOT,
    at: T0,
  });
  recordChatMessage(db, {
    chatId: DM,
    messageId: ROOT,
    episodeId: "c1",
    sender: "fushi",
    fromFushi: true,
    sentAt: T0,
    text: "Coding: retry (brief B1). Reply in this message's thread to talk to it.",
  });
  insertSession(db, {
    sessionId: "sc",
    chatId: DM,
    episodeId: "c1",
    profile: "coding",
    model: "x",
    cwd: "/",
    dial: "light",
    at: T0,
    briefId: "B1",
    repoId: "shop",
    worktreePath: "/t",
    branch: "fushi/retry",
  });
  const dmLine = codingDmLine({
    db,
    ownerDm: { chatId: () => DM, send: async () => ({ ok: false as const, reason: "unused" }) },
    outbox,
    now: () => T0,
  });
  const audits = () =>
    db.prepare("SELECT decision, refs FROM audit WHERE kind = 'outbox.thread_refused'").all() as Array<{
      decision: string;
      refs: string;
    }>;
  return { db, outbox, platform, dmLine, audits, logs };
}

describe("a side lane's thread, and when the platform refuses it (owner decision 2026-12-13)", () => {
  it("the coding desk's line goes in the coding session's thread, recorded with its episode (the real dmLine)", async () => {
    const w = world();
    const r = await w.dmLine("Draft PR opened: https://code.example/pr/1", ROOT);
    assert.ok(r.ok);
    assert.deepEqual(w.platform.sends[0]?.target, {
      kind: "chat",
      chatId: DM,
      replyTo: ROOT,
      inThread: true,
    });
    assert.equal(
      chatMessage(w.db, DM, r.ok ? r.sent.messageId : "")?.episodeId,
      "c1",
      "a reply there reaches it",
    );
    // A line about no session goes into the chat itself.
    await w.dmLine("Brief B9 was waiting.");
    assert.deepEqual(w.platform.sends[1]?.target, { kind: "chat", chatId: DM });
  });

  it("a refused thread: into the chat itself, labelled; the lane marked threadless, audited, never tried again", async () => {
    const w = world();
    w.platform.refuse = true;
    const r = await w.dmLine("Draft PR opened: https://code.example/pr/1", ROOT);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.deepEqual(
      w.platform.sends.map((s) => [s.target, s.text]),
      [
        [
          { kind: "chat", chatId: DM, replyTo: ROOT, inThread: true },
          "Draft PR opened: https://code.example/pr/1",
        ],
        [{ kind: "chat", chatId: DM }, "[coding B1] Draft PR opened: https://code.example/pr/1"],
      ],
    );
    assert.ok(getEpisode(w.db, "c1")?.threadlessAt, "the lane is threadless");
    assert.deepEqual(
      w.audits().map((a) => [a.decision, (JSON.parse(a.refs) as { episodeId: string }).episodeId]),
      [["unthreaded", "c1"]],
    );
    assert.ok(
      w.logs.some((l) => l.includes("refused the thread of c1")),
      w.logs.join("\n"),
    );
    // The session's own reply for its thread: straight into the chat, labelled, no new try at the thread.
    const port = outboxChatPort(w.outbox, () => undefined);
    await port.send(
      DM,
      { form: "text", text: "Which branch?" },
      {
        sessionId: "sc",
        episodeId: "c1",
        replyTo: ROOT,
        inThread: true,
      },
    );
    assert.deepEqual(w.platform.sends.at(-1), {
      target: { kind: "chat", chatId: DM },
      form: "text",
      text: "[coding B1] Which branch?",
    });
    assert.equal(
      w.platform.sends.filter((s) => s.target.kind === "chat" && s.target.inThread).length,
      1,
      "tried once",
    );
    // A closed template keeps its words (it reads back clean); a card goes as it is.
    await port.send(DM, fixedText("timeLimit"), {
      sessionId: "sc",
      episodeId: "c1",
      replyTo: ROOT,
      inThread: true,
    });
    assert.equal(w.platform.sends.at(-1)?.text, "Stopped: time limit.");
    assert.equal(w.audits().length, 1, "audited once");
  });

  it("a progress card in a refused thread opens in the chat itself, and marks the lane", async () => {
    const w = world();
    const opened: Array<{ replyTo?: string; inThread?: boolean }> = [];
    const progress = {
      openProgress: async (
        _chatId: string,
        _view: unknown,
        options: { replyTo?: string; inThread?: boolean } = {},
      ) => {
        opened.push(options);
        return options.inThread
          ? { ok: false as const, reason: "thread-refused: Lark code 230072" }
          : { ok: true as const, handle: { chatId: DM, messageId: "lark:om_card", ref: "card" } };
      },
      updateProgress: async () => ({ ok: true as const }),
      closeProgress: async () => ({ ok: true as const }),
    };
    const port = outboxChatPort(w.outbox, () => undefined, progress as never);
    const handle = await port.progress?.open(
      DM,
      { activity: "Read file" },
      { replyTo: ROOT, inThread: true },
    );
    assert.equal(handle?.messageId, "lark:om_card");
    assert.deepEqual(opened, [{ replyTo: ROOT, inThread: true }, {}]);
    assert.ok(getEpisode(w.db, "c1")?.threadlessAt);
  });
});
