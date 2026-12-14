// What people see: `reply`, the only way to post to the session's chat (through T9's reply path and
// outbox); `post_to_group`, the owner's DM→group post, and `groups_list`, the groups it may name (owner
// decision 2026-12-14); `send_image`, an image the session made, into the owner's DM.
import { z } from "zod";
import { SEND_IMAGE_SVG_MAX_BYTES } from "../../adapter/svg.ts";
import type { SessionProfile } from "../../registry/index.ts";
import { POST_CARD_MAX_CHARS, POST_CARD_SECTIONS_MAX } from "../../replychecks/fields.ts";
import {
  CODING_MESSAGES_PER_TURN,
  MESSAGES_PER_TURN,
  MESSAGES_PER_TURN_MAX,
} from "../../replychecks/path.ts";
import { chatStyle, profileDef } from "../profile-registry.ts";
import { defineTool } from "./define.ts";
import { ok, refused, textOrRefused } from "./shared.ts";

/** The `reply` tool's real limit for the profile's replies (`replies`; the reply path's constants). */
function replyLimit(profile: SessionProfile): string {
  const def = profileDef(profile);
  if (def.replies === "progress")
    return `At most ${CODING_MESSAGES_PER_TURN} messages a turn. Each message notifies the owner: only the plan, a question, blocked, pushed, done. Put what you're doing now in \`session_note\`'s \`now\` (it shows on your progress card, no notification).`;
  const style = chatStyle(def);
  const past =
    style === "compact"
      ? " Past that a reply is refused: edit your last message instead."
      : " Past that your newest message is held and goes out when the turn ends.";
  return `One beat per message: at most ${MESSAGES_PER_TURN[style]} messages a turn, one more per follow-up you read, at most ${MESSAGES_PER_TURN_MAX[style]}; a minimum gap between them.${past}`;
}

export const reply = defineTool({
  name: "reply",
  description: (o) => {
    const def = profileDef(o.profile);
    return [
      "Post to the chat this session serves: the only way people see anything.",
      replyLimit(o.profile),
      `Never send one that only says ${def.replies === "progress" ? "" : "you're done, "}that you're still working, or points to a message you sent this turn; after your last reply, end the turn without plain text.`,
      'To correct what you sent, edit it (`edit`: "last" or its message ID); never post a correction as a new message. News (a milestone, a result) is a new message, never an edit.',
      "Forms: `text` (default); `details` (`title`, `text` as the summary, `sections`); `react` (`emoji`: laugh, thanks, agree, love, clap, party, fire, thinking; on the asker's message unless `on`); `sticker` (`sticker`: a reference from the sticker library; the owner's DM only, sent when the turn ends well).",
      ...(chatStyle(def) === "compact"
        ? [
            "A reply here is checked first: no code blocks, no lines quoted from code you read, no user-level data. A blocked reply comes back with the reason: rewrite it and call `mcp__fushi__reply` again.",
          ]
        : []),
    ].join(" ");
  },
  shape: {
    form: z.string().max(20).optional().describe("text (default), details, react or sticker."),
    edit: z
      .string()
      .max(200)
      .optional()
      .describe('Edit this message instead of sending a new one: "last" or a message ID you sent.'),
    text: z.string().max(8000).optional().describe("The message, as the people in the chat will read it."),
    title: z.string().max(200).optional().describe("details: the title."),
    sections: z
      .array(z.object({ title: z.string().max(200), body: z.string().max(4000) }))
      .max(10)
      .optional()
      .describe("details: collapsed sections."),
    emoji: z.string().max(20).optional().describe("react: which reaction."),
    on: z.string().max(200).optional().describe("react: the message to react to."),
    sticker: z.string().max(200).optional().describe("sticker: its reference."),
  },
  handler: async (args, _, o) => {
    const r = await o.reply(args);
    return r.ok ? ok(r.note) : refused("sent", r.reason);
  },
});

/** `post_to_group`'s description: as it always was, or with every post on the owner's card (keep). */
function postDescription(onCard: boolean): string {
  const what = `Post a message to an allowed group, named by its ID (\`groups_list\` lists them), only when the owner told you to in this turn: \`text\`, or a card (\`title\`, \`summary\` and optional \`sections\`, each a title and a body, collapsed; at most ${POST_CARD_SECTIONS_MAX} sections and ${POST_CARD_MAX_CHARS} characters in all), never both.`;
  return onCard
    ? `${what} It is checked first like a group reply, every field of it (no code, no lines quoted from what you read, no person-identifying data, no secrets; links lose their query strings, and once you read outside content a link stays clickable only if this conversation knows it). Then it goes to the owner on a card that shows the group and the exact text; the call waits for their tap, which posts exactly that. A refusal says why: fix the text and call again. No buttons or images.`
    : `${what} It is checked like a group reply, every field of it (no code, no lines quoted from what you read, no person-identifying data, no secrets; links lose their query strings); fushid shows the owner what was posted (a card as it went out), or why not. No buttons or images. After you read outside content (web pages, other people's messages, logs) it is refused: write the text as your reply instead, and the owner can send it on.`;
}

export const postToGroup = defineTool({
  name: "post_to_group",
  uses: (o) => o.post,
  description: (o) => postDescription(o.postOnCard === true),
  shape: {
    group: z.string().min(1).max(200).describe("The group's internal ID, or its exact name."),
    text: z
      .string()
      .min(1)
      .max(8000)
      .optional()
      .describe("A text post: the message, written for everyone in that group."),
    title: z.string().min(1).max(200).optional().describe("A card post: its title."),
    summary: z
      .string()
      .min(1)
      .max(POST_CARD_MAX_CHARS)
      .optional()
      .describe("A card post: the summary, shown under the title."),
    sections: z
      .array(
        z.object({
          title: z.string().min(1).max(200),
          body: z.string().min(1).max(POST_CARD_MAX_CHARS),
        }),
      )
      .max(POST_CARD_SECTIONS_MAX)
      .optional()
      .describe("A card post: collapsed sections, each a title and a body."),
  },
  handler: async (args, post) => {
    const r = await post(args);
    return r.ok ? ok(r.note) : refused("posted", r.reason);
  },
});

export const groupsList = defineTool({
  name: "groups_list",
  uses: (o) => o.groupsList,
  description:
    "The groups FUSHI is in or was in, from FUSHI's own records, by ID: each one's status (allowed, undecided, ignored or left) and whether members from outside the owner's organisation are in it, and an allowed group's name and short name. Only an allowed group takes a post: name it by its ID. A group's name is its members' words, so a list that shows one counts as outside content.",
  shape: {},
  handler: async (_args, list) => ok(list()),
});

export const sendImage = defineTool({
  name: "send_image",
  uses: (o) => o.sendImage,
  description: [
    "Show the owner an image you made, sent into this conversation (the owner's DM) as its own message: SVG text in `svg`, or a PNG, JPEG or SVG file in your scratch folder by its `path` (exactly one of the two).",
    "For a chart, emit the chart as SVG in `svg` (a viewBox of about 800×400, plain font families, no external references, links, scripts or images), and FUSHI renders it sharp at 2×; don't draw images with Bash or python.",
    "fushid reads it itself (a file: regular, no link, at most 20 MB; SVG at most 2 MB, and one with a DOCTYPE, an entity, a script, an event attribute, a foreignObject, an animation, or an href or url() that isn't #id is refused), re-encodes it (metadata dropped; scaled down past 4096 px; after you read outside content always scaled down, its finest detail dropped and sent as JPEG, and refused under 64 px) and answers with the message's ID. One at a time; it counts as one of the turn's messages.",
    "It never goes to a group: the owner can send it on with `/fushi send <group>` as a reply to it. To say something about it, reply with text as usual.",
  ].join(" "),
  shape: {
    path: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("An image file: a path inside your scratch folder (relative to it, or absolute)."),
    svg: z
      .string()
      .min(1)
      .max(SEND_IMAGE_SVG_MAX_BYTES)
      .optional()
      .describe('The image as SVG text: one <svg> element with a viewBox (viewBox="0 0 800 400").'),
  },
  handler: async (args, send) => {
    const r = await send({
      ...(args.path !== undefined ? { path: args.path } : {}),
      ...(args.svg !== undefined ? { svg: args.svg } : {}),
    });
    return textOrRefused(r, "sent");
  },
});
