// `/fushi send <group>` (safeguards §2.5, the Rule of Two): the owner forwards one of FUSHI's messages in
// their DM to an allowlisted group, verbatim, with no model in the loop. A session that read outside content
// can't post (it holds private data and untrusted text); it writes the text as a reply, and the owner sends
// that exact message on by quote-replying it with this command. fushid parses the command from the verified
// owner's message only (src/core/commands), and takes the text from the outbox row that sent the quoted
// message, so no session can trigger a forward or change what goes.
//
// What goes: the text of a session's `text` or `details` message in the owner's DM, as the row holds it
// (edits included), normalised (invisible characters removed, Unicode spaces made plain, markdown links shown
// as `text (URL)`, link queries and fragments stripped), and refused if it holds a known secret value. Not a
// fushid line, a card, an owner notice or a sticker; not a message older than the outbox keeps rows; not one
// whose session is still in a turn (it could still edit it). An image a session sent with `send_image`
// (safeguards §2.8) goes on as the same upload: fushid re-encoded it before it reached the DM.
import type { OutboundMessage } from "../adapter/contract.ts";
import { type Db, getSession, outboxSentMessage } from "../registry/index.ts";
import { secretCheck } from "../replychecks/checks.ts";
import { joinedText, mapText, strictText } from "../replychecks/fields.ts";
import { stripLinkQueries } from "../replychecks/links.ts";
import { findGroup, type PostGroup } from "../replychecks/path.ts";

/**
 * The forward's message: the quoted one's form, every text field normalised; an image (safeguards §2.8) as
 * the same upload, already re-encoded before it reached the DM.
 */
export type ForwardMessage = Extract<
  OutboundMessage,
  { form: "text" } | { form: "details" } | { form: "image" }
>;

export interface ForwardOptions {
  db: Db;
  /** The allowlisted groups, as `post_to_group` names them. */
  groups: () => readonly PostGroup[];
  /** Known secret values: a forward holding one is refused. */
  secrets: () => Iterable<string>;
  /** The running adapter's extra links (`ChatAdapter.extraLinks`): stripped too, after the core's. */
  extraLinks?: () => ((text: string) => readonly string[]) | undefined;
  /** Sends to a group as the owner's instruction (the outbox and its membership check). */
  send: (
    chatId: string,
    message: ForwardMessage,
  ) => Promise<{ ok: true; messageId?: string } | { ok: false; reason: string }>;
}

/** Unicode format characters (zero-width spaces and joiners, bidi controls, tag characters) and variation selectors. */
const INVISIBLE = /\p{Cf}|\p{Variation_Selector}/gu;
/** Unicode spaces other than the plain one, and the line and paragraph separators. */
const SPACES = /[\p{Zs}]/gu;
const LINE_BREAKS = /\u2028|\u2029/g;
/** A markdown link: its text and its http(s) target. */
const MD_LINK = /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g;

/**
 * A forwarded text as it goes out: invisible characters removed, every Unicode space a plain space, a
 * markdown link whose text isn't its URL shown as `text (URL)`, then link query strings and fragments
 * stripped. Nothing else changes. Pure.
 */
export function normaliseForward(text: string, extraLinks?: (text: string) => readonly string[]): string {
  const plain = text.replace(INVISIBLE, "").replace(SPACES, " ").replace(LINE_BREAKS, "\n");
  const shown = plain.replace(MD_LINK, (_whole, label: string, url: string) =>
    label.trim() === "" || label.trim() === url ? url : `${label} (${url})`,
  );
  return stripLinkQueries(shown, extraLinks).text;
}

/** The forward: the quoted message's form and every text field, normalised (never a `mention`). */
function normalised(
  m: Exclude<ForwardMessage, { form: "image" }>,
  extraLinks?: (text: string) => readonly string[],
): ForwardMessage {
  return mapText(m, (t) => normaliseForward(t, extraLinks));
}

export type ForwardOutcome =
  | { ok: true; line: string; refs: Record<string, unknown> }
  | { ok: false; line: string; reason: string; refs?: Record<string, unknown> };

/**
 * Forwards the FUSHI message `parentId` of the owner's DM `dmChatId` to the group `group` names. The
 * owner's DM line and the audit refs (IDs and the length, never the text).
 */
export async function forwardMessage(
  o: ForwardOptions,
  i: { dmChatId: string; parentId: string | undefined; group: string },
): Promise<ForwardOutcome> {
  const refuse = (reason: string, line: string): ForwardOutcome => ({ ok: false, reason, line });
  if (i.parentId === undefined)
    return refuse(
      "no-quote",
      "Reply to one of FUSHI's messages with `/fushi send <group>` to send that message as written.",
    );
  if (i.group.trim() === "") return refuse("no-group", "Name the group: `/fushi send <group>`.");
  const row = outboxSentMessage(o.db, i.dmChatId, i.parentId);
  if (!row)
    return refuse(
      "not-found",
      "That isn't one of FUSHI's messages I still have (I keep them 30 days): nothing sent.",
    );
  const message = row.payload as OutboundMessage;
  if (
    row.origin !== "session" ||
    row.sessionId === undefined ||
    (message.form !== "text" && message.form !== "details" && message.form !== "image")
  )
    return refuse(
      "not-session-text",
      "Only a reply FUSHI wrote, or an image it sent, can be sent on, not its own notices, cards or stickers: nothing sent.",
    );
  const s = getSession(o.db, row.sessionId);
  if (s && s.status !== "closed" && s.turn !== "idle" && s.turn !== "finished")
    return refuse(
      "turn-running",
      "That conversation is still working and could still change that message: send it once it's done.",
    );
  const found = findGroup(o.groups(), i.group);
  if (!found.ok) return refuse("group", `Not sent: ${found.reason}.`);
  const target = found.group;
  const name = target.name ? `"${target.name}"` : target.chatId;
  // An image goes on as the same upload (re-encoded, and scaled down for a tainted session, before it
  // reached the DM: safeguards §2.8); it has no text to normalise or check. The owner saw it. A text goes on
  // as its `strict` fields where the DM reply left links inside code as written (safeguards §2.5): a group's
  // rendering may not show the code as code (a plain-text fallback), and normalising may change its lines.
  const out: ForwardMessage =
    message.form === "image"
      ? { form: "image", image: message.image }
      : normalised(strictText(message), o.extraLinks?.());
  // Safeguards §2.8: the owner is told when the image came from a conversation that had read outside content.
  const tainted = message.form === "image" && message.outside === true;
  if (out.form !== "image") {
    const secret = secretCheck(joinedText(out), o.secrets());
    if (!secret.ok) return refuse("secret", `Not sent to ${name}: ${secret.reason}.`);
  }
  const r = await o.send(target.chatId, out);
  const refs = {
    outboxId: row.outboxId,
    sessionId: row.sessionId,
    group: target.chatId,
    ...(message.form === "image"
      ? {
          form: "image",
          tainted: message.outside === true,
          ...(message.sha256 ? { sha256: message.sha256 } : {}),
        }
      : out.form !== "image"
        ? { chars: joinedText(out).length }
        : {}),
  };
  if (!r.ok) return { ok: false, reason: "send", line: `Not sent to ${name}: ${r.reason}.`, refs };
  return {
    ok: true,
    line: tainted
      ? `Sent to ${name}. That image came from a conversation that had read outside content.`
      : `Sent to ${name}.`,
    refs,
  };
}
