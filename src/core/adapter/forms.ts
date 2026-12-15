// Fallbacks for message forms (T5, §3 "Adapters declare capabilities", §4 Message forms): the core sends a
// semantic form, and where the platform lacks what the form needs it becomes plain text, or nothing.
import type { AckSignal, Capabilities, OutboundMessage } from "./contract.ts";

const ACK_TEXT: Record<AckSignal, string> = { seen: "👀", done: "✅", picked_up: "👀 on it" };

/**
 * The message to actually send for `message` on a platform with `caps`, or `undefined` when nothing should
 * go out (a `react` or `sticker` without support, a `status` update without cards or edits, the controls
 * card without buttons).
 */
export function planForm(message: OutboundMessage, caps: Capabilities): OutboundMessage | undefined {
  switch (message.form) {
    case "text":
      if (caps.mentions || !message.mention) return message;
      return {
        form: "text",
        text: message.text,
        ...(message.strict !== undefined ? { strict: message.strict } : {}),
      };
    case "ack":
      return caps.reactions ? message : { form: "text", text: ACK_TEXT[message.signal] };
    case "react":
      return caps.reactions ? message : undefined;
    case "sticker":
      return caps.stickers ? message : undefined;
    case "image":
      // No text stands in for an image: without the capability nothing goes out.
      return caps.imageSend === true ? message : undefined;
    case "status":
      if (caps.cards && (caps.cardButtons || !message.stop)) return message;
      if (caps.cards) {
        const { stop: _stop, ...rest } = message;
        return rest;
      }
      // Without cards: an edited text line, or nothing until the answer where edits are missing too.
      if (!caps.editInPlace && message.state === "working") return undefined;
      return { form: "text", text: `${message.title}: ${message.text}` };
    case "details": {
      if (caps.cards) return message;
      // One text, which no markdown element of a card shows: from the `strict` fields where the message has
      // them (safeguards §2.5).
      const f = message.strict ?? message;
      return {
        form: "text",
        text: [f.title, f.summary, ...f.sections.map((s) => `${s.title}\n${s.body}`)].join("\n\n"),
      };
    }
    case "controls":
      // Without buttons the card is no control at all: the terminal and `/fushi stop|start` remain.
      return caps.cards && caps.cardButtons ? message : undefined;
    case "sticker_card":
      // Its form needs buttons: without them there is no way to answer it in chat.
      return caps.cards && caps.cardButtons ? message : undefined;
    case "setup_list":
      if (caps.cards && caps.cardButtons) return message;
      return {
        form: "text",
        text: [
          `FUSHI was added to ${message.rows.length} groups:`,
          ...message.rows.map((r) => `- "${r.group.name}" (${r.group.memberCount} members)`),
          "Decide with `/fushi groups`.",
        ].join("\n"),
      };
    case "approval":
    case "setup":
    case "check":
      if (caps.cards && caps.cardButtons) return message;
      // A session can never get buttons through text, so the decision moves to the console.
      return { form: "text", text: textOfCard(message) };
  }
}

function textOfCard(message: Extract<OutboundMessage, { form: "approval" | "setup" | "check" }>): string {
  if (message.form === "approval") {
    return `${message.title}\n${message.summary}\n${message.action}\nDecide with \`fushi approvals\`.`;
  }
  if (message.form === "setup") {
    if (message.answer)
      return `Whom FUSHI answers in "${message.group.name}": reply \`/fushi allow <chat> everyone\` or name the people.`;
    if (message.why)
      return `${message.why}\nGroup: "${message.group.name}" (${message.group.memberCount} members). Decide with \`/fushi groups\`.`;
    return `FUSHI was added to "${message.group.name}" (${message.group.memberCount} members). Decide with \`/fushi groups\`.`;
  }
  return message.text;
}
