// A message's content as a session reads it back (quotes, `chat_history`): its text, with each image, file or
// sticker as a short placeholder instead (`[image ref=fake:m1/img_2]`, `[file: report.pdf]`,
// `[sticker ref=fake:file_1]`, which the sticker library expands for a session). A card's text is what the
// adapter read of it (`[card]` when it had none).
// Nothing is downloaded here: an image's placeholder carries its reference, which the session's
// `view_image` tool takes to open it (same chat only). A forwarded bundle's text is already its transcript
// (./forward.ts), which shows its images' placeholders where they were sent: those aren't repeated.
import type { Attachment, MessageEvent } from "./contract.ts";

const KIND: Record<Attachment["kind"], string> = {
  image: "image",
  file: "file",
  audio: "audio",
  video: "video",
};

/** File names in a placeholder: one line, at most 60 characters, no brackets. */
function fileName(name: string): string {
  const t = name.replace(/[\s[\]]+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

/** One attachment's placeholder: an image with the reference `view_image` takes, a file with its name. */
export function attachmentText(a: Attachment): string {
  if (a.kind === "image") return `[image ref=${a.ref}]`;
  return a.name ? `[${KIND[a.kind]}: ${fileName(a.name)}]` : `[${KIND[a.kind]}]`;
}

/**
 * The text, then a placeholder per attachment the text doesn't already show (a forwarded transcript shows
 * its images in place); a sticker, card or other content with no text says so.
 */
export function contentText(m: {
  text: string;
  contentType: MessageEvent["contentType"];
  attachments: readonly Attachment[];
  sticker?: { ref: string } | undefined;
}): string {
  const parts: string[] = [];
  const text = m.text.trim();
  if (text !== "") parts.push(text);
  for (const a of m.attachments) {
    const shown = attachmentText(a);
    if (!text.includes(shown)) parts.push(shown);
  }
  // A sticker by its reference: sessions read it as the sticker library describes it (src/core/stickers).
  if (m.sticker && text === "") parts.push(`[sticker ref=${m.sticker.ref}]`);
  if (parts.length === 0)
    parts.push(
      m.contentType === "sticker"
        ? "[sticker]"
        : m.contentType === "forward"
          ? "[forwarded history]"
          : m.contentType === "card"
            ? "[card]"
            : m.contentType === "shared_chat"
              ? "[shared group]"
              : m.contentType === "other"
                ? "[card or other content]"
                : `[${m.contentType}]`,
    );
  return parts.join(" ");
}
