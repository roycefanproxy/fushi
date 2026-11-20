// Forwarded messages (a bundle of chat history someone forwards as one message) as a session reads them: the
// adapter reads the bundle's messages and hands them here, and the message's `text` becomes a transcript,
// one entry per forwarded message (who, when, what), a nested bundle inside braces, media as placeholders.
// Everything is capped: nesting depth, messages and characters; what doesn't fit is a "+N more" marker.
// The transcript is message text like any other: untrusted content, labelled by who forwarded it. The
// images it shows are the forward's own attachments (`forwardImages`): referenced through the bundle in the
// chat, attached to a turn that answers it and opened by `view_image` like any message's images.
import { attachmentText, contentText } from "./content.ts";
import type { Attachment, MessageEvent } from "./contract.ts";

/** One forwarded message, as the adapter could read it. */
export interface ForwardedItem {
  /** Who sent it: a display name the adapter knows, else a stable placeholder (`participant 1`). */
  from: string;
  /** ISO 8601. */
  sentAt?: string;
  /** Normalised text (mentions as `@name`, FUSHI's own mention removed). */
  text: string;
  contentType: MessageEvent["contentType"];
  attachments: Attachment[];
  /**
   * A nested bundle (`contentType: "forward"`): its messages, oldest first. Left out when it wasn't read:
   * past the depth cap or the read budget (`unread: "cap"`), or the read failed (`unread: "failed"`).
   */
  items?: ForwardedItem[];
  unread?: "cap" | "failed";
}

export interface ForwardCaps {
  /** Bundles nested deeper than this (the forwarded message itself is depth 1) aren't expanded. */
  depth: number;
  /** Forwarded messages shown in all, nested ones included. */
  messages: number;
  /** The transcript's length, give or take its closing markers (`FORWARD_SLACK_CHARS` per level). */
  chars: number;
  /** One message's text is cut to this. */
  entryChars: number;
}

export const FORWARD_CAPS: ForwardCaps = { depth: 3, messages: 50, chars: 3_000, entryChars: 500 };
/** What the closing markers of one nesting level (`(+N more)`, `}`) may add past `chars`. */
export const FORWARD_SLACK_CHARS = 32;
/** A bundle that couldn't be read at all. */
export const FORWARD_UNREADABLE = "[forwarded history: could not be read]";
/** How a transcript starts: the core's own format, so a stored message is recognised as one. */
export const FORWARD_HEAD = "[forwarded history:";

/**
 * The images a bundle's transcript shows (nested bundles' too), in order, each once: the forward's own
 * attachments. An image the transcript left out (past a cap) isn't one.
 */
export function forwardImages(items: readonly ForwardedItem[], transcript: string): Attachment[] {
  const out: Attachment[] = [];
  const seen = new Set<string>();
  const walk = (list: readonly ForwardedItem[]) => {
    for (const it of list) {
      for (const a of it.attachments)
        if (a.kind === "image" && !seen.has(a.ref) && transcript.includes(attachmentText(a))) {
          seen.add(a.ref);
          out.push(a);
        }
      if (it.items) walk(it.items);
    }
  };
  walk(items);
  return out;
}

/** Whether a message's text is a forwarded-history transcript (or its placeholder). */
export function isForwardText(text: string): boolean {
  return text.startsWith(FORWARD_HEAD);
}

const count = (n: number) => `${n} message${n === 1 ? "" : "s"}`;

function time(iso: string | undefined): string {
  if (!iso) return "time unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "time unknown" : `${d.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** A sender label on one line: no brackets or line breaks, at most 40 characters. */
function label(from: string): string {
  const t = from.replace(/[\s[\]{}]+/g, " ").trim() || "someone";
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

function cutTo(text: string, max: number): string {
  if (max <= 1) return "…";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The transcript of a bundle's messages (oldest first), within `caps`. */
export function forwardTranscript(items: readonly ForwardedItem[], caps: ForwardCaps = FORWARD_CAPS): string {
  const out: string[] = [];
  const st = { messages: 0, chars: 0 };
  const push = (line: string) => {
    out.push(line);
    st.chars += line.length + 1;
  };
  // The header always fits; past it, only lines within `caps.chars` (markers and `}` are the slack).
  push(`${FORWARD_HEAD} ${count(items.length)}]`);
  if (items.length === 0) return out[0] as string;
  level(items, 1, "", push, st, caps);
  return out.join("\n");
}

function level(
  items: readonly ForwardedItem[],
  depth: number,
  indent: string,
  push: (line: string) => void,
  st: { messages: number; chars: number },
  caps: ForwardCaps,
): void {
  const more = (i: number) => push(`${indent}(+${items.length - i} more)`);
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as ForwardedItem;
    const head = `${indent}[${label(it.from)} · ${time(it.sentAt)}] `;
    // Room for this entry's text (and its line break), else the rest of this level is one marker.
    const room = caps.chars - st.chars - head.length - 1;
    if (st.messages >= caps.messages || room < 16) {
      more(i);
      return;
    }
    if (it.contentType === "forward") {
      const nested = it.items;
      const expand = nested !== undefined && nested.length > 0 && depth < caps.depth;
      const line = expand
        ? `${head}forwarded ${count(nested.length)}: {`
        : nested
          ? `${head}[forwarded history: ${count(nested.length)}${nested.length > 0 ? ", not expanded" : ""}]`
          : `${head}${it.unread === "failed" ? FORWARD_UNREADABLE : "[forwarded history: not expanded]"}`;
      if (line.length - head.length > room) {
        more(i);
        return;
      }
      st.messages++;
      push(line);
      if (expand) {
        level(nested, depth + 1, `${indent}  `, push, st, caps);
        push(`${indent}}`);
      }
      continue;
    }
    st.messages++;
    // Continuation lines are indented under their entry; the indent counts against the room. A long text
    // is cut before its attachments' placeholders, which stay whole: an image's reference opens it.
    const max = Math.min(caps.entryChars, room);
    const indented = (t: string) => t.split("\n").join(`\n${indent}  `);
    const tail = it.attachments.map(attachmentText).join(" ");
    const text = it.text.trim();
    const body =
      tail !== "" && tail.length + 1 < max
        ? text === ""
          ? tail
          : `${cutTo(indented(text), max - tail.length - 1)} ${tail}`
        : cutTo(indented(cutTo(contentText(it), max)), room);
    push(`${head}${body}`);
  }
}
