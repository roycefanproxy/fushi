// Chat by default (T6, owner decisions 2026-11-12: "casual chat should feel like chat", then "everything
// is chat by default"). A question, its answer and the follow-ups are one unlabelled chat episode, whatever
// tools the session used: no label, no summary refresh, never a routing candidate, closed after the chat
// window idle. Greetings, thanks, acknowledgements, emoji and banter are certain chat with no model call.
// A chat episode is promoted to a labelled work episode (label, summary refresh, router candidate) only
// when it needs to last: it created something lasting (a coding-handoff brief, an approval, a scheduled
// follow-up or job, a topic link), someone came back to it after the chat window while other labelled
// work was open in the chat, or someone asked to track it ("keep track of this").
import type { AuditLog } from "../audit/index.ts";
import {
  type Db,
  getEpisode,
  type LastingReason,
  lastingReason,
  promoteEpisode,
  recentMessages,
} from "../registry/index.ts";

/**
 * The chat window by default (persona `routing.chatWindowMinutes`): a chat episode closes after this long
 * without activity, and coming back to it after this long, while other labelled work is open, labels it.
 */
export const CHAT_IDLE_MINUTES = 30;

/** A short label from a message: its first line, cut at a word, at most 60 characters. */
export function openerLabel(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").replace(/\s+/g, " ").trim();
  if (line === "") return "(no text)";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 59);
  const sp = cut.lastIndexOf(" ");
  return `${sp > 30 ? cut.slice(0, sp) : cut}…`;
}

/**
 * What certain chat a message is. `greeting`, `thanks` and `banter` are chat wherever they come; `ack`
 * ("ok", "got it") and `emoji` (emoji only) may be the answer to a question in a work episode, so the
 * router takes them as chat only when the sender has no active work episode.
 */
export type ChatSignal = "greeting" | "thanks" | "banter" | "ack" | "emoji";

const PHRASES: ReadonlyArray<[ChatSignal | "filler", string]> = [
  [
    "greeting",
    String.raw`good\s+(?:morning|afternoon|evening|night|day)|how\s+(?:are|r)\s+(?:you|u|things)|(?:are\s+)?(?:you|u)\s+there|any(?:one|body)\s+(?:there|here|home)|ping|pong|test(?:ing)?|how'?s\s+it\s+going|how\s+is\s+it\s+going|what'?s\s+up|whats\s+up|wassup|sup|hi+|hello+|hey+|heya|hiya|yo|howdy|morning|evening|gm|gn|night|g'?day|你好|您好|嗨|哈喽|早上好|早安|晚上好|晚安|早`,
  ],
  [
    "thanks",
    String.raw`thank\s+(?:you|u)|many\s+thanks|much\s+appreciated|appreciate\s+it|thanks|thank|thx|tysm|ty|cheers|谢谢|多谢|感谢|谢了`,
  ],
  ["banter", "lol+|lmao|rofl|ha(?:ha)+h?|he(?:he)+|xd|哈哈+|呵呵|嘿嘿"],
  [
    "ack",
    String.raw`sounds\s+good|got\s+it|all\s+right|no\s+worries|ok(?:ay)?|kk?|cool|nice|great|awesome|gotcha|noted|perfect|alright|np|好的|收到|明白|嗯+`,
  ],
  [
    "filler",
    "fushi|there|so|much|a|lot|again|all|everyone|guys|team|mate|buddy|man|you|u|very|really|for|the|help|doing|today|and|oh|ah|wow|你|啦|了|呀|哦|啊",
  ],
];

const PHRASE_RE = new RegExp(
  `^(?:${PHRASES.map(([k, p]) => `(?<${k === "filler" ? "f" : k}>${p})`).join("|")})(?=[\\s]|$|[\\p{Script=Han}])\\s*`,
  "iu",
);
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3/gu;

/** The certain-chat signal of a message, or undefined when it may be anything else. */
export function chatSignal(text: string): ChatSignal | undefined {
  const raw = text.trim();
  if (raw === "" || raw.length > 60) return undefined;
  const noEmoji = raw.replace(EMOJI_RE, " ");
  let t = noEmoji
    .toLowerCase()
    .replace(/[.,!?;:~…，。！？、～()*_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t === "") return noEmoji.length === raw.length ? undefined : "emoji";
  const seen = new Set<ChatSignal>();
  for (let i = 0; t !== "" && i < 12; i++) {
    const m = PHRASE_RE.exec(t);
    if (!m || m[0] === "") return undefined;
    for (const k of ["greeting", "thanks", "banter", "ack"] as const) if (m.groups?.[k]) seen.add(k);
    t = t.slice(m[0].length);
  }
  if (t !== "") return undefined;
  for (const k of ["greeting", "thanks", "banter", "ack"] as const) if (seen.has(k)) return k;
  return undefined;
}

/** Whether the signal is chat even while the sender has an active work episode. */
export function chatWhateverActive(s: ChatSignal): boolean {
  return s === "greeting" || s === "thanks" || s === "banter";
}

const TRACK_RE =
  /^(?:(?:please|pls|can\s+you|could\s+you|let'?s)\s+)?(?:keep\s+track\s+of|keep\s+tabs\s+on|track)\s+(?:this|that|it)(?:\s+(?:one|thread))?(?:\s+as\s+an?\s+(?:topic|thread))?(?:\s+(?:please|pls))?(?:\s*[:,.!;-]+\s*|\s+|$)(.*)$/isu;
const TRACK_ZH_RE =
  /^(?:请|帮我)?(?:跟踪|跟进|记录|追踪)(?:一下)?(?:这个|这件事|这事)?[\s:：,，。!！]*(.*)$/su;

/**
 * An explicit request to track the conversation ("keep track of this", "track this as a topic: …"): the
 * words after it (a name for it, maybe empty), or undefined when the message is no such request.
 */
export function trackRequest(text: string): string | undefined {
  const t = text.trim();
  const m = TRACK_RE.exec(t) ?? TRACK_ZH_RE.exec(t);
  if (!m) return undefined;
  return (m[1] ?? "").replace(/[\s.!?。！？]+$/u, "").trim();
}

/**
 * A label for a chat episode being promoted (the summary refresh improves it after the turn): the first
 * person message of its recent ones that says something (not a greeting or "ok", not "track this").
 */
export function chatLabel(db: Db, episodeId: string): string {
  const said = recentMessages(db, episodeId, 12).filter((m) => !m.fromFushi && m.text.trim() !== "");
  const real = said.filter((m) => chatSignal(m.text) === undefined && trackRequest(m.text) === undefined);
  return openerLabel((real[0] ?? said[0])?.text ?? "");
}

/** Why a chat episode was promoted: something lasting, a return after the chat window, or a request. */
export type PromotionReason = LastingReason | "returned" | "explicit";

/** Promotes a chat episode to a labelled work episode, audited `episode.promoted`; false if it wasn't one. */
export function promoteChat(
  db: Db,
  episodeId: string,
  reason: PromotionReason,
  label: string,
  audit?: Pick<AuditLog, "write">,
): boolean {
  const ep = getEpisode(db, episodeId);
  if (ep?.kind !== "chat") return false;
  if (!promoteEpisode(db, episodeId, label.trim() === "" ? chatLabel(db, episodeId) : openerLabel(label)))
    return false;
  audit?.write({
    actor: "fushid",
    kind: "episode.promoted",
    decision: reason,
    refs: { chatId: ep.chatId, episodeId },
  });
  return true;
}

/**
 * The promotion check after a chat episode's turn (and before its idle close): promoted when its sessions
 * created something lasting; tool calls alone never count. Returns whether the episode is (now) a work one.
 */
export function promoteIfLasting(db: Db, episodeId: string, audit?: Pick<AuditLog, "write">): boolean {
  const ep = getEpisode(db, episodeId);
  if (!ep) return false;
  if (ep.kind === "work") return true;
  const reason = lastingReason(db, episodeId);
  return reason !== undefined && promoteChat(db, episodeId, reason, "", audit);
}
