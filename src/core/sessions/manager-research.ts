// The session manager's `research` tool (safeguards §5): a question for the quarantined researcher
// (src/core/research), from words a person wrote. fushid reads the question itself:
//   - **people's messages**, by their IDs: each must be in the calling session's own chat and one of the
//     running turn's messages or in their quote chains (never one only a `chat_history` read showed, so a
//     manipulated session can't pick older words to send out), sent by a person, typed (not a forward, a
//     file, an image, a card or a sticker), and never a `/fushi` command, an alert or one of FUSHI's
//     messages. In the owner's DM only the owner's own; in a group, any member's;
//   - **questions the session wrote** (`question`, or up to 5 as `questions`), only where the profile allows
//     them (an owner session). Clean, they run at once: the guard marks the session as it allows the call,
//     before this runs, so the guard's own record that it allowed them while the session was clean
//     (`Live.cleanQuestions`) is what lets them through. Marked, they are an outflow the owner approves
//     (§2.5): they go on one approval card in the owner's DM (src/core/research/card.ts), the tool returns
//     at once, and the answers come back as a fushid turn on the owner's Run all.
// The result is outside content: the session is marked before it reads it (the guard already marked it as
// the call was allowed, `FUSHI_RESULTS`), and the sources are pages its replies may link to (§2.5).
import { chatMessage, isCommandMessage, ownerContentMark, type SessionRow } from "../registry/index.ts";
import { checkQuestions } from "../research/card.ts";
import type { ResearchAnswer } from "../research/researcher.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mayResearch, othersAsk, profileDef, writtenQuestions } from "./profile-registry.ts";
import { markCarried } from "./taint.ts";

/** What `research` reads of the manager's options. */
export type ResearchToolOptions = Pick<
  SessionManagerOptions,
  "db" | "hub" | "audit" | "chatLog" | "research"
>;

/** The source a research result marks its reader with. */
export const RESEARCH_MARK = "a research result (public web pages)";

type Answer = { ok: true; text: string } | { ok: false; reason: string };

/** The questions a `research` call wrote (`question`, or `questions`), as given; undefined for none. */
function writtenOf(a: { question?: unknown; questions?: unknown }): unknown[] | undefined {
  if (Array.isArray(a.questions)) return a.questions;
  if (typeof a.question === "string" && a.question.trim() !== "") return [a.question];
  return undefined;
}

/**
 * The questions a `research` call wrote, as the guard's record and the tool compare them: one question
 * trimmed, or a batch as JSON; undefined for none.
 */
export function questionKey(a: { question?: unknown; questions?: unknown } | undefined): string | undefined {
  if (!a) return undefined;
  if (Array.isArray(a.questions))
    return JSON.stringify(a.questions.map((q) => (typeof q === "string" ? q.trim() : q)));
  return typeof a.question === "string" && a.question.trim() !== "" ? a.question.trim() : undefined;
}

/** The messages a question may name: the running turn's, and those in their quote chains. */
function turnMessages(live: Live): Set<string> {
  const ids = new Set<string>();
  for (const m of live.turn?.messages ?? []) {
    if (m.messageId) ids.add(m.messageId);
    for (const q of m.quoteChain ?? []) ids.add(q.messageId);
  }
  return ids;
}

/** Why one message can't be part of a question, or its text. */
function messageText(
  o: ResearchToolOptions,
  live: Live,
  row: SessionRow,
  id: string,
  members: boolean,
): { ok: true; text: string } | { ok: false; reason: string } {
  const from = o.research?.from;
  const m = chatMessage(o.db, row.chatId, id);
  if (!m || !from) return { ok: false, reason: `${id} isn't a message of this chat` };
  if (!turnMessages(live).has(id))
    return { ok: false, reason: `${id} isn't one of this turn's messages or a message they quote` };
  if (m.fromFushi) return { ok: false, reason: `${id} is FUSHI's own message, not a person's` };
  if (isCommandMessage(o.db, row.chatId, id)) return { ok: false, reason: `${id} is a command` };
  const who = from(row.chatId, m.sender);
  if (who === "alert") return { ok: false, reason: `${id} is an alert, not a person's words` };
  if (!members && who !== "owner") return { ok: false, reason: `${id} isn't the owner's own message` };
  // Typed words only: a forward, a file, an image, a card or a sticker is someone else's content.
  if (ownerContentMark({ text: m.text, contentType: m.contentType }) !== undefined)
    return { ok: false, reason: `${id} isn't typed text (a forward, a file, a card or a sticker)` };
  const text = m.text.trim();
  if (text === "") return { ok: false, reason: `${id} has no text` };
  return { ok: true, text };
}

/** `research`: the question from people's messages (or the owner session's own questions), researched. */
export async function research(
  o: ResearchToolOptions,
  live: Live,
  row: SessionRow,
  a: {
    messages?: readonly string[] | undefined;
    question?: string | undefined;
    questions?: readonly string[] | undefined;
  },
): Promise<Answer> {
  // Safeguards §5: the guard's clean-question record for this call is taken first, before any refusal, so
  // a refused call leaves none behind for a later, marked one (the turn's end clears the rest).
  const key = questionKey(a);
  const recorded = key !== undefined && live.cleanQuestions?.delete(key) === true;
  const r = o.research;
  if (!r) return { ok: false, reason: "research isn't available" };
  if (!live.turn) return { ok: false, reason: "no turn is running" };
  const def = profileDef(row.profile);
  if (!mayResearch(def)) return { ok: false, reason: "research isn't available in this session" };
  if (o.chatLog?.mode(row.chatId) === "post_only")
    return { ok: false, reason: "this chat is post_only: its messages are never read" };
  if (a.questions !== undefined && a.question !== undefined)
    return { ok: false, reason: "pass `question` or `questions`, not both" };
  const ids = [...new Set(a.messages ?? [])];
  const written = writtenOf(a);
  // Allowed while clean: now (the call didn't come through the guard), or when the guard allowed it.
  let how = written === undefined ? undefined : writtenQuestions(def, live.integrity.outside);
  if (how === "card" && recorded) how = "run";
  if (how === "refuse")
    return {
      ok: false,
      reason:
        "a question you wrote can't go to the web here: pass the IDs of the messages that ask it (`messages`)",
    };
  if (how === "card") {
    // Safeguards §5: a marked session's own questions are an outflow the owner approves, on one card.
    if (!r.card)
      return {
        ok: false,
        reason:
          "this session read outside content, so a question you wrote can't go to the web: pass the owner's own messages (`messages`)",
      };
    if (ids.length > 0)
      return {
        ok: false,
        reason:
          "the owner's card holds only questions you wrote: call `research` with the owner's `messages` on their own",
      };
    const c = r.card({
      sessionId: row.sessionId,
      chatId: row.chatId,
      questions: written ?? [],
      source: live.integrity.sources[0],
    });
    return c.ok ? { ok: true, text: c.text } : { ok: false, reason: c.reason };
  }
  if (ids.length === 0 && written === undefined)
    return { ok: false, reason: "pass the IDs of the messages that ask the question (`messages`)" };
  if (a.questions !== undefined && ids.length > 0)
    return { ok: false, reason: "pass `messages` or `questions`, not both" };
  const parts: string[] = [];
  for (const id of ids) {
    const t = messageText(o, live, row, id, othersAsk(def));
    if (!t.ok) return { ok: false, reason: t.reason };
    parts.push(t.text);
  }
  // A batch the session wrote: each question on its own, checked as a card's are (count, length, plain).
  let batch: string[] | undefined;
  if (a.questions !== undefined) {
    const c = checkQuestions(a.questions, []);
    if (!c.ok) return { ok: false, reason: c.reason };
    batch = c.questions;
  } else if (written !== undefined) parts.push(String(written[0]).trim());
  // Safeguards §4: the result is outside content; the mark goes up before anything of it is read.
  markCarried(o, live, [RESEARCH_MARK]);
  const asks = batch ?? [parts.join("\n\n")];
  const answers: ResearchAnswer[] = [];
  for (const question of asks)
    answers.push(
      await r.ask({
        sessionId: row.sessionId,
        chatId: row.chatId,
        question,
        via: written !== undefined ? "question" : "messages",
        messageIds: ids,
        ownerChat: !othersAsk(def),
      }),
    );
  // Safeguards §2.5: a source is a page its replies may link to once it is marked.
  for (const answer of answers) {
    if (!answer.ok) continue;
    live.fetchedUrls ??= new Set();
    for (const u of answer.sources) live.fetchedUrls.add(u);
  }
  if (batch === undefined) {
    const one = answers[0] as ResearchAnswer;
    return one.ok ? { ok: true, text: one.text } : one;
  }
  if (!answers.some((x) => x.ok))
    return { ok: false, reason: (answers[0] as { reason: string }).reason ?? "the research failed" };
  return {
    ok: true,
    text: answers
      .map(
        (x, i) =>
          `Question ${i + 1}: ${(batch as string[])[i]}\n${x.ok ? x.text : `Not researched: ${x.reason}.`}`,
      )
      .join("\n\n"),
  };
}
