// `/fushi research` (safeguards §5): the owner sends a question a session wrote on to the quarantined
// researcher, with no model in the loop. A session that read outside content may not send a question it
// wrote to the web (§2.5: its text sent out); it writes the question as a reply, and the owner sends that
// exact message on by quote-replying it with this command. fushid parses the command from the verified
// owner's message only (src/core/commands), takes the text from the outbox row that sent the quoted message
// and normalises it as `/fushi send` does, and the researcher's checked summary goes back to the session that
// wrote it, as a fushid turn (outside content: it marks the session). The question is refused, as a session's
// is, when it holds a known secret value or the session's caps are spent (src/core/research/researcher.ts).
import type { OutboundMessage } from "../adapter/contract.ts";
import { type Db, getSession, outboxSentMessage } from "../registry/index.ts";
import { joinedText, strictText } from "../replychecks/fields.ts";
import type { ResearchAnswer, ResearchAsk } from "../research/researcher.ts";
import { normaliseForward } from "./send.ts";

export interface ResearchCommandOptions {
  db: Db;
  /** Whether a session's profile offers `research` (the result goes back to it). */
  offered: (sessionId: string) => boolean;
  ask: (a: ResearchAsk) => Promise<ResearchAnswer>;
  /** The result, as a fushid turn of the session that wrote the question; `gone`: it closed meanwhile. */
  deliver: (sessionId: string, text: string, dedupId: string) => "delivered" | "gone";
  /** A later line in the owner's DM (the research failed, or its session is gone). */
  later: (text: string) => void;
}

export type ResearchCommandOutcome =
  | { ok: true; line: string; refs: Record<string, unknown>; done: Promise<void> }
  | { ok: false; line: string; reason: string };

/** The turn a session gets with the researcher's answer to the question it wrote. */
export function researchTurn(answer: string): string {
  return `[fushid] The owner sent the question you wrote on to the researcher (\`/fushi research\`). Its answer:\n${answer}\nAnswer the owner from it.`;
}

/**
 * Researches the FUSHI message `parentId` of the owner's DM `dmChatId`, as written: the session that wrote it
 * gets the answer. The owner's line now; the research runs on (`done`).
 */
export function researchCommand(
  o: ResearchCommandOptions,
  i: { dmChatId: string; parentId: string | undefined; commandId: string },
): ResearchCommandOutcome {
  const refuse = (reason: string, line: string): ResearchCommandOutcome => ({ ok: false, reason, line });
  if (i.parentId === undefined)
    return refuse(
      "no-quote",
      "Reply to one of FUSHI's messages with `/fushi research` to send the question it wrote to the researcher.",
    );
  const row = outboxSentMessage(o.db, i.dmChatId, i.parentId);
  if (!row)
    return refuse(
      "not-found",
      "That isn't one of FUSHI's messages I still have (I keep them 30 days): nothing researched.",
    );
  const message = row.payload as OutboundMessage;
  if (
    row.origin !== "session" ||
    row.sessionId === undefined ||
    (message.form !== "text" && message.form !== "details")
  )
    return refuse(
      "not-session-text",
      "Only a reply FUSHI wrote can go to the researcher, not its own notices, cards or stickers: nothing researched.",
    );
  const sessionId = row.sessionId;
  const s = getSession(o.db, sessionId);
  if (!s || s.status === "closed" || s.status === "stopped")
    return refuse(
      "gone",
      "That conversation is closed, so there's nowhere for the answer to go: nothing researched.",
    );
  if (s.turn !== "idle" && s.turn !== "finished")
    return refuse(
      "turn-running",
      "That conversation is still working and could still change that message: send it once it's done.",
    );
  if (!o.offered(sessionId))
    return refuse("not-offered", "That conversation can't take research: nothing researched.");
  // Safeguards §2.5: its `strict` fields where the DM reply left links inside code as written. The researcher
  // reads a URL whatever its formatting, so code shields nothing there.
  const question = normaliseForward(joinedText(strictText(message))).trim();
  const refs = { outboxId: row.outboxId, sessionId, chars: question.length };
  const done = (async () => {
    const a = await o.ask({
      sessionId,
      chatId: i.dmChatId,
      question,
      via: "command",
      messageIds: [i.parentId as string],
      ownerChat: true,
    });
    if (!a.ok) {
      o.later(`Not researched: ${a.reason}.`);
      return;
    }
    if (o.deliver(sessionId, researchTurn(a.text), `research:${i.commandId}`) === "gone")
      o.later("The research is done, but its conversation closed meanwhile: nothing delivered.");
  })().catch((err: unknown) => o.later(`Not researched: ${(err as Error).message.slice(0, 200)}.`));
  return {
    ok: true,
    line: "Researching it: the answer goes to the conversation that wrote the question.",
    refs,
    done,
  };
}
