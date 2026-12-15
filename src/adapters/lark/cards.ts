// Rendering message forms as Lark messages (T5): `text` as a rich-text post holding one markdown (`md`)
// element, so bold, lists, links and code render (plain text where a post can't carry it), and JSON 2.0
// cards for `status` (edited in place, with a Stop button), the progress card (with a Stop button while it is live), `details` (collapsed sections), `approval`, the
// setup card and the live check's card, and the controls card at the top of the owner's DM. Every button
// carries the card token fushid recorded; the core checks it on a click.
// Text from a session, the model or anyone else is never trusted as markup: it is escaped where it is put
// into a message (./escape.ts), never stripped, so it shows as written and only the mentions the core asked
// for go out (no `@all`, hidden link or image from a model). FUSHI's own markup goes around the escaped text.
import {
  ANSWER_FIELD,
  type ApprovalOutcome,
  type CardButton,
  type CardToken,
  type ControlsState,
  type OutboundMessage,
  type ProgressSummary,
  type ProgressView,
  SendRefused,
  type StatusState,
} from "../../core/adapter/contract.ts";
import { escapeCardMarkdown, escapePlain, escapePostMarkdown } from "./escape.ts";
import { toPlatform } from "./ids.ts";

const MAX_FIELD = 4_000;

/**
 * Removes Lark mention markup (`<at …>name</at>`, a bare `<at …>`) from text read from Lark (names, other
 * bots' cards), until none is left: one pass would join `<a<at>t id=all>` into a new tag. Outbound text is
 * escaped instead (./escape.ts).
 */
export function stripMentions(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(/<at\b[^>]*>(.*?)<\/at>/gis, "$1").replace(/<\/?at\b[^>]*>/gi, "");
    if (next === out) return out;
    out = next;
  }
}

/** At most `max` characters (the last one `…` when cut). */
function cut(text: string, max = MAX_FIELD): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Untrusted text for a card `markdown` element: cut, then escaped. */
function mdText(text: string, max = MAX_FIELD): string {
  return escapeCardMarkdown(cut(text, max));
}

/** Untrusted text for a card `plain_text` field: cut, then escaped. */
function plain(text: string, max = MAX_FIELD): string {
  return escapePlain(cut(text, max));
}

/** The value a button carries back; `fushi: "1"` marks FUSHI's own buttons. */
export function buttonValue(token: CardToken, choice: string): Record<string, string> {
  return { fushi: "1", p: token.purpose, r: token.refId, h: token.hash, n: token.nonce, c: choice };
}

export interface RenderedMessage {
  msgType: "text" | "post" | "interactive" | "sticker" | "image";
  content: string;
}

/** Lark takes a post (rich text) of at most 30 KB; a plain text message may be larger. */
export const POST_MAX_BYTES = 30 * 1024;

/** A post with one paragraph holding one `md` element (it renders bold, lists, links, inline code and code blocks). */
export function postContent(markdown: string): string {
  return JSON.stringify({ en_us: { title: "", content: [[{ tag: "md", text: markdown }]] } });
}

/** A person's open ID as a mention may carry it (`ou_…`): never `all`, no quote or bracket. */
const MENTION_ID = /^ou_[A-Za-z0-9_-]+$/;

/**
 * `openIdOf` maps a person's internal ID to the open ID Lark's mention markup needs (unknown: no mention).
 * `plain`: a `text` form as a plain text message (the fallback where Lark refused the post).
 */
/**
 * The shape of an image key as Lark gives one for an upload (`img_v3_…`): a shape check only, so nothing
 * can leave the JSON string; that the key is FUSHI's own upload is the core's to know (only an upload's
 * handle goes into the `image` form).
 */
export const IMAGE_KEY = /^img_[A-Za-z0-9_-]{1,200}$/;

export function renderMessage(
  message: OutboundMessage,
  stickerKey: (ref: string) => string,
  openIdOf: (personId: string) => string | undefined,
  options: { plain?: boolean } = {},
): RenderedMessage {
  switch (message.form) {
    case "text": {
      // The core's mentions only (fushid's own field: the people a reply answers), each a person's open ID:
      // never `all`, nothing that could close the attribute.
      const tags = (message.mention ?? [])
        .map((p) => openIdOf(p))
        .filter((id): id is string => id !== undefined && MENTION_ID.test(id))
        .map((id) => `<at user_id="${id}"></at>`);
      // Safeguards §2.5: where a marked session's links were left in code, the core's `strict` text holds
      // them too. It is shown wherever the code may not show as code: after the mentions (its first line no
      // longer starts the text) and in plain text.
      const held = message.strict ?? message.text;
      const as = (body: string) => [...tags, escapePostMarkdown(body)].join(" ");
      if (!options.plain) {
        const content = postContent(as(tags.length > 0 ? held : message.text));
        if (Buffer.byteLength(content, "utf8") <= POST_MAX_BYTES) return { msgType: "post", content };
      }
      return { msgType: "text", content: JSON.stringify({ text: as(held) }) };
    }
    case "sticker":
      return { msgType: "sticker", content: JSON.stringify({ file_key: stickerKey(message.sticker) }) };
    case "image": {
      // The key `im.v1.image.create` returned for an upload of fushid's re-encoded bytes (safeguards §2.8).
      const key = stickerKey(message.image);
      if (!IMAGE_KEY.test(key)) throw new SendRefused("not an image key's shape (`img_…`)");
      return { msgType: "image", content: JSON.stringify({ image_key: key }) };
    }
    case "setup":
      if (message.answer) return interactive(answerCard(message, openIdOf));
      return interactive(renderCard(message));
    case "status":
    case "details":
    case "approval":
    case "check":
    case "controls":
      return interactive(renderCard(message));
    case "sticker_card":
      return interactive(stickerCard(message, openIdOf));
    case "setup_list":
      return interactive(setupListCard(message));
    case "ack":
    case "react":
      throw new Error(`${message.form} is a reaction, not a message`);
  }
}

/**
 * A card's request body in bytes as Lark takes it: the content is a JSON string inside it (escaped again),
 * with the receiver, the type and the idempotency key at their longest.
 */
export function cardBodyBytes(content: string): number {
  const body = { receive_id: "x".repeat(64), msg_type: "interactive", content, uuid: "x".repeat(50) };
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}

/**
 * A card message, refused when Lark would refuse it (a card's request body is at most 30 KB,
 * CARD_MAX_BYTES), so nothing is cut to fit.
 */
function interactive(card: object): RenderedMessage {
  const content = JSON.stringify(card);
  const bytes = cardBodyBytes(content);
  if (bytes > CARD_MAX_BYTES)
    throw new SendRefused(
      `the card is ${Math.ceil(bytes / 1024)} KB as Lark takes it, over its 30 KB limit: shorten it`,
    );
  return { msgType: "interactive", content };
}

/**
 * The adapter's `fits` (genericity §4.1.1): whether Lark takes `message` as one send, rendered exactly as
 * `renderMessage` renders it. A card fits when its request body is at most CARD_MAX_BYTES; a text always
 * fits (a post over POST_MAX_BYTES goes as a plain text message); a reaction isn't a message and always
 * fits. Anything else `renderMessage` refuses (an image handle of the wrong shape) doesn't. Pure.
 */
export function fitsLark(
  message: OutboundMessage,
  stickerKey: (ref: string) => string,
  openIdOf: (personId: string) => string | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (message.form === "ack" || message.form === "react") return { ok: true };
  try {
    renderMessage(message, stickerKey, openIdOf);
    return { ok: true };
  } catch (err) {
    if (err instanceof SendRefused) return { ok: false, reason: err.message };
    throw err;
  }
}

type CardMessage = Extract<
  OutboundMessage,
  { form: "status" | "details" | "approval" | "setup" | "check" | "controls" }
>;

const STATUS_COLOR: Record<StatusState, string> = {
  working: "blue",
  done: "green",
  stopped: "grey",
  failed: "red",
};

/** A decided approval card: approved green, denied red, expired or cancelled grey (pending is orange). */
const APPROVAL_COLOR: Record<ApprovalOutcome, string> = {
  approved: "green",
  denied: "red",
  expired: "grey",
  cancelled: "grey",
};

const CONTROLS_COLOR: Record<ControlsState, string> = {
  running: "green",
  stopped: "red",
  limited: "orange",
  adapter_disconnected: "orange",
  down: "grey",
  replaced: "grey",
};

const md = (content: string) => ({ tag: "markdown", content });

function card(title: string, template: string, elements: unknown[], summary?: string) {
  return {
    schema: "2.0",
    config: { update_multi: true, ...(summary ? { summary: { content: plain(summary, 100) } } : {}) },
    header: { title: { tag: "plain_text", content: plain(title, 200) }, template },
    body: { elements },
  };
}

function buttons(token: CardToken, list: readonly CardButton[]): unknown[] {
  return list.map((b) => ({
    tag: "button",
    text: { tag: "plain_text", content: plain(b.label, 40) },
    type: b.style ?? "default",
    behaviors: [{ type: "callback", value: buttonValue(token, b.choice) }],
  }));
}

/** A collapsed section: markdown `body`, or the elements given. */
function panel(title: string, body: string | unknown[]) {
  return {
    tag: "collapsible_panel",
    expanded: false,
    // Framed, tinted header with a chevron, so a collapsed section doesn't read as body text.
    background_color: "grey-50",
    border: { color: "grey", corner_radius: "6px" },
    padding: "4px 8px 4px 8px",
    header: {
      title: md(`**${mdText(title, 200)}**`),
      background_color: "grey-100",
      vertical_align: "center",
      padding: "6px 8px 6px 8px",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "16px 16px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: typeof body === "string" ? [md(mdText(body))] : body,
  };
}

/** A fenced block that can't be closed early by the text inside it. */
/**
 * Text that must be shown whole (an approval's action: what the tap releases) as code blocks, each at most
 * `MAX_FIELD` characters as sent: measured after escaping (a `<` gains a joiner, so a block of them doubles)
 * and with its fences. Split between lines; a longer line on its own, split by code point (never between the
 * halves of a surrogate pair): never cut. The desk bounds the text (8,000 characters).
 */
function fencedWhole(text: string): string[] {
  const esc = (t: string) => escapePlain(t).replace(/```/g, "ˋˋˋ");
  const room = MAX_FIELD - "```\n\n```".length;
  const hard = (line: string): string[] => {
    if (esc(line).length <= room) return [line];
    const out: string[] = [];
    let cur = "";
    let size = 0;
    for (const ch of line) {
      const n = esc(ch).length;
      if (cur !== "" && size + n > room) {
        out.push(cur);
        cur = "";
        size = 0;
      }
      cur += ch;
      size += n;
    }
    out.push(cur);
    return out;
  };
  const pieces: string[][] = [[]];
  let size = 0;
  for (const line of text.split("\n").flatMap(hard)) {
    const cur = pieces.at(-1) as string[];
    const n = esc(line).length;
    const add = (cur.length > 0 ? 1 : 0) + n;
    if (cur.length > 0 && size + add > room) {
      pieces.push([line]);
      size = n;
    } else {
      cur.push(line);
      size += add;
    }
  }
  return pieces.map((p) => `\`\`\`\n${esc(p.join("\n"))}\n\`\`\``);
}

export function renderCard(message: CardMessage): object {
  switch (message.form) {
    case "status": {
      const elements: unknown[] = [md(mdText(message.text))];
      if (message.stop && message.state === "working") {
        elements.push(...buttons(message.stop, [{ label: "Stop", choice: "stop", style: "danger" }]));
      }
      return card(message.title, STATUS_COLOR[message.state], elements, message.text);
    }
    case "details": {
      // Safeguards §2.5: where a marked session's links were left in code, the core's `strict` fields hold
      // them too: shown in the plain-text title and summary, in a section's title (wrapped in bold), and in
      // a field cut to fit.
      const st = message.strict;
      const fit = (t: string, strict: string | undefined) =>
        strict !== undefined && t.length > MAX_FIELD ? strict : t;
      return card(
        st?.title ?? message.title,
        "blue",
        [
          md(mdText(fit(message.summary, st?.summary))),
          ...message.sections.map((s, i) => {
            const h = st?.sections[i];
            return panel(h?.title ?? s.title, fit(s.body, h?.body));
          }),
        ],
        st?.summary ?? message.summary,
      );
    }
    case "approval": {
      // The action whole, in pieces if it must: it is what the tap releases (never cut).
      const elements: unknown[] = [md(mdText(message.summary)), ...fencedWhole(message.action).map(md)];
      if (message.reasons.length > 0)
        elements.push(md(message.reasons.map((r) => `- ${mdText(r, 300)}`).join("\n")));
      if (message.resolved !== undefined) elements.push(md(`**${mdText(message.resolved, 200)}**`));
      else elements.push(...buttons(message.token, message.buttons));
      return card(
        message.title,
        message.resolved === undefined ? "orange" : APPROVAL_COLOR[message.outcome ?? "cancelled"],
        elements,
        message.summary,
      );
    }
    case "setup": {
      const g = message.group;
      const lines = [
        ...(message.why ? [mdText(message.why, 300)] : []),
        `**Group:** ${mdText(g.name, 200)}`,
        ...(message.mentionedBy || message.mentionedByName
          ? [`**Mentioned by:** ${mdText(message.mentionedByName ?? "a member", 200)}`]
          : message.why
            ? []
            : [`**Added by:** ${mdText(g.addedByName ?? (message.addedBy ? "a member" : "unknown"), 200)}`]),
        `**Members:** ${g.memberCount}`,
        `**From outside your organisation:** ${g.outsideMembers}`,
        `**Other bots:** ${g.otherBotCount}`,
        `**Suggested kind:** ${message.suggestedKind}${message.suggestedWhy ? ` (${mdText(message.suggestedWhy, 100)})` : ""}`,
      ];
      if (message.resolved === undefined)
        lines.push("Nothing was posted there and none of its messages were read.");
      const elements: unknown[] = [md(lines.join("\n"))];
      if (message.warning) elements.push(md(`**Warning:** ${mdText(message.warning, 500)}`));
      if (message.resolved !== undefined) elements.push(md(`**${mdText(message.resolved, 200)}**`));
      else elements.push(...buttons(message.token, message.buttons));
      return card(
        message.why ? "Group FUSHI isn't set up for" : "FUSHI was added to a group",
        message.warning ? "red" : "blue",
        elements,
        g.name,
      );
    }
    case "controls":
      // Replaced by a newer card: one muted line, no header, no button.
      if (message.state === "replaced")
        return {
          schema: "2.0",
          config: { update_multi: true, summary: { content: plain(message.status, 100) } },
          body: { elements: [md(`<font color='grey'>${mdText(message.status, 200)}</font>`)] },
        };
      return card(
        message.title ?? "FUSHI controls",
        message.title !== undefined && message.buttons.length === 0 ? "grey" : CONTROLS_COLOR[message.state],
        [
          md(`**${mdText(message.status, 200)}**`),
          ...(message.lines && message.lines.length > 0
            ? [md(message.lines.map((l) => mdText(l, 300)).join("\n"))]
            : []),
          ...buttons(message.token, message.buttons),
        ],
        message.status,
      );
    case "check":
      return card(
        "FUSHI adapter check",
        "blue",
        [
          md(mdText(message.text)),
          panel("A collapsed section", "If you can read this after expanding it, collapsed sections work."),
          ...buttons(message.token, message.buttons),
        ],
        "Adapter check",
      );
  }
}

// ─── several groups' setup in one card ────────────────────────────────────────

/**
 * Lark refuses a card whose request body is over 30 KB ("卡片及富文本消息请求体最大不能超过30KB", the send
 * message docs; error 230025); `interactive` refuses one before sending, and the adapter's `fits` says so
 * before the core sends (it splits a setup list until each part fits).
 */
export const CARD_MAX_BYTES = 30 * 1024;

/**
 * Several groups' setup (JSON 2.0): one section per group, its facts in one markdown line (name, members,
 * outside members, suggested kind, who added it), any warning, then that row's buttons side by side (each
 * carrying the row's own token), or its outcome once decided. Rows are divided by a rule.
 */
export function setupListCard(m: Extract<OutboundMessage, { form: "setup_list" }>): object {
  const elements: unknown[] = [];
  m.rows.forEach((r, i) => {
    if (i > 0) elements.push({ tag: "hr" });
    const g = r.group;
    const facts = [
      `**${mdText(g.name || g.chatId, 120)}**`,
      ...(g.memberCount > 0 ? [`${g.memberCount} members`] : []),
      ...(g.outsideMembers > 0 ? [`⚠ ${g.outsideMembers} from outside your organisation`] : []),
      `suggested: ${r.suggestedKind}${r.suggestedWhy ? ` (${mdText(r.suggestedWhy, 60)})` : ""}`,
      ...(r.mentionedBy || r.mentionedByName
        ? [`mentioned by ${mdText(r.mentionedByName ?? "a member", 60)}`]
        : g.addedByName
          ? [`added by ${mdText(g.addedByName, 60)}`]
          : []),
    ];
    elements.push(md([...(r.why ? [mdText(r.why, 200)] : []), facts.join(" · ")].join("\n")));
    if (r.warning) elements.push(md(`**Warning:** ${mdText(r.warning, 300)}`));
    if (r.resolved !== undefined) elements.push(md(`**${mdText(r.resolved, 200)}**`));
    else
      elements.push({
        tag: "column_set",
        horizontal_spacing: "8px",
        columns: buttons(r.token, r.buttons).map((b) => ({
          tag: "column",
          width: "auto",
          elements: [b],
        })),
      });
  });
  const open = m.rows.filter((r) => r.resolved === undefined).length;
  const part = m.part && m.part.of > 1 ? ` (${m.part.index}/${m.part.of})` : "";
  return card(
    `FUSHI was added to ${m.rows.length} groups${part}`,
    open === 0 ? "grey" : m.rows.some((r) => r.warning && r.resolved === undefined) ? "orange" : "blue",
    [md("Nothing was posted in them and none of their messages were read. Decide each row."), ...elements],
    open === 0 ? "All decided" : `${open} to decide`,
  );
}

// ─── `/fushi allow`'s card ────────────────────────────────────────────────────

/**
 * Whom FUSHI answers in a group (JSON 2.0): a form with a multi person picker offering the group's members
 * (open_ids as `options`, so Lark shows their names and avatars) and Save (a submit: the picks arrive as
 * `form_value.people_answer`, an array even for one), then "Everyone in the group" and Cancel outside the
 * form. Decided: the outcome line only.
 */
export function answerCard(
  m: Extract<OutboundMessage, { form: "setup" }>,
  openIdOf: (personId: string) => string | undefined,
): object {
  const g = m.group;
  const elements: unknown[] = [md(`**Group:** ${mdText(g.name, 200)}\n**Members:** ${g.memberCount}`)];
  if (m.resolved !== undefined) {
    elements.push(md(`**${mdText(m.resolved, 500)}**`));
    return card("Whom FUSHI answers", "grey", elements, g.name);
  }
  const a = m.answer ?? { candidates: [], selected: [] };
  const options = [...new Set(a.candidates)]
    .map((p) => openIdOf(p))
    .filter((v): v is string => v !== undefined)
    .slice(0, AUDIENCE_OPTIONS_MAX);
  const picked = a.selected
    .map((p) => openIdOf(p))
    .filter((v): v is string => v !== undefined && options.includes(v));
  const save = m.buttons.find((b) => b.choice === "save");
  const form: unknown[] = [
    {
      tag: "multi_select_person",
      name: ANSWER_FIELD,
      placeholder: { tag: "plain_text", content: "People FUSHI answers here" },
      options: options.map((value) => ({ value })),
      ...(picked.length > 0 ? { selected_values: picked } : {}),
    },
  ];
  if (save)
    form.push({
      tag: "button",
      name: "save",
      text: { tag: "plain_text", content: plain(save.label, 40) },
      type: save.style ?? "primary",
      form_action_type: "submit",
      behaviors: [{ type: "callback", value: buttonValue(m.token, save.choice) }],
    });
  elements.push({ tag: "form", name: "answer_form", elements: form });
  elements.push(
    ...buttons(
      m.token,
      m.buttons.filter((b) => b.choice !== "save"),
    ),
  );
  return card("Whom FUSHI answers", "blue", elements, g.name);
}

// ─── the owner's sticker card ─────────────────────────────────────────────────

/**
 * The sticker card's form fields. A field named `person…` is a person picker (its value an open_id),
 * `people…` a multi person picker (open_ids), `groups…` a multi-select of groups (chat IDs).
 */
export const STICKER_FIELDS = {
  person: "person",
  name: "name",
  explanation: "explanation",
  groups: "groups_also",
  people: "people_also",
  names: "names_also",
} as const;

/** Most options one multi-select offers. */
const AUDIENCE_OPTIONS_MAX = 50;

/**
 * The owner's sticker card (JSON 2.0): what the library says of the sticker, the suggestions as hints, and
 * a form: a person picker offering the suggested people and the owner (Lark's picker lists only the chat's
 * members without options, and a DM's members are the owner), a name field and an explanation field, all
 * prefilled, submitted by Save. With an audience: "Also OK to send in / to", a multi-select of FUSHI's
 * groups by name, a multi person picker (people whose open_id is known) and a field for other people's
 * names (`Name` or `Name (group)`), prefilled with what the label allows now. Not a real person and Skip
 * are plain buttons outside the form. Decided: the outcome line instead of the form and buttons.
 */
/** The "Also OK to send in / to" fields of the sticker card's form. */
function audienceFields(
  a: NonNullable<Extract<OutboundMessage, { form: "sticker_card" }>["audience"]>,
  openIdOf: (personId: string) => string | undefined,
): unknown[] {
  const chat = (id: string) => {
    try {
      return toPlatform(id);
    } catch {
      return undefined;
    }
  };
  const fields: unknown[] = [
    md(
      "**Also OK to send in / to** (besides chats the person is in; never a group with people from outside):",
    ),
  ];
  const groups = a.groups
    .map((g) => ({ value: chat(g.chatId), name: g.name }))
    .filter((g): g is { value: string; name: string } => g.value !== undefined)
    .slice(0, AUDIENCE_OPTIONS_MAX);
  const pickedGroups = a.allowed.groups
    .map(chat)
    .filter((v): v is string => v !== undefined && groups.some((g) => g.value === v));
  if (groups.length > 0)
    fields.push({
      tag: "multi_select_static",
      name: STICKER_FIELDS.groups,
      placeholder: { tag: "plain_text", content: "Groups" },
      options: groups.map((g) => ({
        text: { tag: "plain_text", content: plain(g.name, 60) },
        value: g.value,
      })),
      ...(pickedGroups.length > 0 ? { selected_values: pickedGroups } : {}),
    });
  const people = [...new Set([...a.people, ...a.allowed.people.map((p) => p.id)])]
    .map((p) => openIdOf(p))
    .filter((v): v is string => v !== undefined)
    .slice(0, AUDIENCE_OPTIONS_MAX);
  const pickedPeople: string[] = [];
  const typed: string[] = [];
  for (const p of a.allowed.people) {
    const open = openIdOf(p.id);
    if (open && people.includes(open)) pickedPeople.push(open);
    else if (p.name) typed.push(p.name.replace(/[,;\n]/g, " "));
  }
  if (people.length > 0)
    fields.push({
      tag: "multi_select_person",
      name: STICKER_FIELDS.people,
      placeholder: { tag: "plain_text", content: "People" },
      options: people.map((value) => ({ value })),
      ...(pickedPeople.length > 0 ? { selected_values: pickedPeople } : {}),
    });
  const names = typed.join(", ");
  fields.push({
    tag: "input",
    name: STICKER_FIELDS.names,
    label: { tag: "plain_text", content: "Other people, by name" },
    placeholder: { tag: "plain_text", content: "e.g. Alex Wu, Sam (IM team)" },
    max_length: 500,
    ...(names !== "" ? { default_value: cut(names, 500) } : {}),
  });
  return fields;
}

export function stickerCard(
  m: Extract<OutboundMessage, { form: "sticker_card" }>,
  openIdOf: (personId: string) => string | undefined,
): object {
  const lines = [`**What it shows:** ${mdText(m.description, 300)}`];
  if (m.caption) lines.push(`**Text in it:** ${mdText(m.caption, 200)}`);
  const elements: unknown[] = [md(lines.join("\n"))];
  if (m.resolved !== undefined) {
    elements.push(md(`**${mdText(m.resolved, 800)}**`));
    return card(m.title, "grey", elements, m.title);
  }
  if (m.suggestions.length > 0)
    elements.push(
      md(
        `**Suggestions** (nothing is saved until you press Save):\n${m.suggestions.map((x) => `- ${mdText(x, 200)}`).join("\n")}`,
      ),
    );
  const save = m.buttons.find((b) => b.choice === "save");
  const form: unknown[] = [];
  if (m.askPerson) {
    const options = m.candidates
      .map((p) => openIdOf(p))
      .filter((id): id is string => id !== undefined)
      .map((value) => ({ value }));
    const initial = m.prefill.person ? openIdOf(m.prefill.person) : undefined;
    if (options.length > 0)
      form.push({
        tag: "select_person",
        name: STICKER_FIELDS.person,
        placeholder: { tag: "plain_text", content: "Who it is (a suggested colleague)" },
        options,
        ...(initial && options.some((o) => o.value === initial) ? { initial_option: initial } : {}),
      });
    form.push({
      tag: "input",
      name: STICKER_FIELDS.name,
      label: { tag: "plain_text", content: "Who it is" },
      placeholder: { tag: "plain_text", content: "Their name" },
      max_length: 80,
      ...(m.prefill.name ? { default_value: cut(m.prefill.name, 80) } : {}),
    });
    if (m.audience) form.push(...audienceFields(m.audience, openIdOf));
  }
  form.push({
    tag: "input",
    name: STICKER_FIELDS.explanation,
    input_type: "multiline_text",
    rows: 3,
    label: { tag: "plain_text", content: "What it means, when it's used" },
    placeholder: { tag: "plain_text", content: "e.g. our team's inside joke for a deploy going well" },
    max_length: 500,
    ...(m.prefill.explanation ? { default_value: cut(m.prefill.explanation, 500) } : {}),
  });
  if (save)
    form.push({
      tag: "button",
      name: "save",
      text: { tag: "plain_text", content: plain(save.label, 40) },
      type: save.style ?? "primary",
      form_action_type: "submit",
      behaviors: [{ type: "callback", value: buttonValue(m.token, save.choice) }],
    });
  elements.push({ tag: "form", name: "sticker_note", elements: form });
  elements.push(
    ...buttons(
      m.token,
      m.buttons.filter((b) => b.choice !== "save"),
    ),
  );
  return card(m.title, m.askPerson ? "orange" : "blue", elements, m.title);
}

// ─── the progress card (CardKit, plain updates) ─────────────────────────────────

/** The progress card's activity element ID (the summary card keeps the same element). */
export const PROGRESS_ACTIVITY = "fushi_activity";

/** The activity line: small and grey; nothing in it can open a tag. */
export function progressActivity(activity: string): string {
  const line = cut(activity, 200).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<font color='grey'>${line}</font>`;
}

/** The progress card's status line element ID (the session's `now`, plain text). */
export const PROGRESS_HEADLINE = "fushi_headline";

/**
 * A JSON 2.0 card for `cardkit.v1.card.create` and each `cardkit.v1.card.update` while long work runs: the
 * session's status line when it set one (`view.headline`, plain text: nothing in it renders as markup), the
 * activity line (the steps so far and the elapsed time) and, with `stop`, the owner's Stop button.
 * Streaming mode stays off, so the button is always clickable (CardKit's docs don't promise callbacks on a
 * streaming card); the whole card is replaced on each update. There is no answer area: the answer is only
 * ever its own message.
 */
export function progressCard(view: ProgressView, stop?: CardToken): object {
  const headline = view.headline?.replace(/\s+/g, " ").trim() ?? "";
  const elements: unknown[] = [
    ...(headline === ""
      ? []
      : [
          {
            tag: "div",
            element_id: PROGRESS_HEADLINE,
            text: { tag: "plain_text", content: plain(headline, 150) },
          },
        ]),
    {
      tag: "markdown",
      element_id: PROGRESS_ACTIVITY,
      text_size: "notation",
      content: progressActivity(view.activity),
    },
  ];
  if (stop) elements.push(...buttons(stop, [{ label: "Stop", choice: "stop", style: "danger" }]));
  return {
    schema: "2.0",
    config: { update_multi: true, streaming_mode: false, summary: { content: "Working on it…" } },
    body: { elements },
  };
}

/**
 * The card a finished segment's progress card becomes (`cardkit.v1.card.update`, no button): the summary
 * line, small and grey (`✓ Done · read 2 files · 42 s`), and under it the turn's own line when this was
 * the turn's last card (`Turn: 12 min · 2 commits · pushed fushi/retry`), over a collapsed "Steps" section listing what the
 * session did, as plain text (nothing in a step renders as markup), `+N more` past the cap.
 */
export function progressSummaryCard(summary: ProgressSummary): object {
  const lines = [summary.line, ...(summary.turn ? [summary.turn] : [])];
  const elements: unknown[] = [
    {
      tag: "markdown",
      element_id: PROGRESS_ACTIVITY,
      text_size: "notation",
      content: lines.map(progressActivity).join("\n"),
    },
  ];
  if (summary.steps.length > 0) {
    const lines = summary.steps.map((s) => plain(s.label, 100).replace(/\s+/g, " ").trim());
    if (summary.more > 0) lines.push(`+${summary.more} more`);
    elements.push(
      panel("Steps", [
        { tag: "div", text: { tag: "plain_text", content: lines.join("\n"), text_size: "notation" } },
      ]),
    );
  }
  return {
    schema: "2.0",
    config: { update_multi: true, streaming_mode: false, summary: { content: plain(summary.line, 100) } },
    body: { elements },
  };
}
