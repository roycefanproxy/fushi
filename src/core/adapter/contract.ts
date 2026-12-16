// The core ↔ chat adapter contract (T5, design §3 "Core ↔ adapter contract"). Everything here uses internal
// IDs (`<adapter>:<platform id>`): people, chats, tenants, messages, threads, stickers and attachments. Only
// the adapter maps them to and from the platform's IDs; the core never looks inside one.

/** What a platform can do; the core falls back where something is missing (./forms.ts). */
export interface Capabilities {
  threads: boolean;
  quoteReply: boolean;
  mentions: boolean;
  cards: boolean;
  /** Cards whose buttons call back to the adapter (approvals, Stop, the setup card). */
  cardButtons: boolean;
  /** `false`, or how often one sent message may be edited and how many edits it allows (`null`: no cap). */
  editInPlace: false | { minIntervalMs: number; maxEdits: number | null };
  reactions: boolean;
  stickers: boolean;
  /** Messages visible only to the asker inside a group. */
  askerOnly: boolean;
  /** Without a membership lookup an adapter can't serve groups: there is no fallback for the check. */
  membershipLookup: boolean;
  /** A bot menu's clicks arrive as events (audited and ignored: the controls card replaces the menu). */
  botMenu: boolean;
  /**
   * Showing one of FUSHI's own messages as the chat's top notice, the bar at the top of the chat window
   * (`setTopNotice`): the controls card's first choice in the owner's DM. The platform may refuse it in some
   * chats; the card is pinned instead. There is no read-back, so it is re-applied at each connection.
   */
  topNotice: boolean;
  /**
   * Pinning a message in a chat (`pin`, `unpin`, `pinnedMessages`): the controls card's fallback placement
   * (the card a newer one replaced is unpinned).
   */
  pins: boolean;
  /**
   * Reading a chat's messages back (`readHistory`, `readMessage`): what the platform didn't deliver while
   * fushid was down or disconnected is fetched at start and after each reconnect; a quoted message the
   * registry doesn't hold is read by ID; a session's `chat_history` tool pages through its own chat.
   * Without it, missed messages are lost and quotes carry only what the registry kept.
   */
  historyRead: boolean;
  /**
   * Sending to a person by their ID (a `dm` target) before any DM with them is known: the platform opens
   * or finds the DM and the result names its chat (`Sent.chatId`). The controls card and the owner's
   * notices go out this way on the first start. Without it, they wait until the owner's first DM names the
   * chat and are posted there (a `chat` target).
   */
  dmByPersonId: boolean;
  /**
   * A live progress card (`openProgress`, `updateProgress`, `closeProgress`): while long work in a turn
   * runs (in the owner's DM only), one card shows activity (sanitised steps and the elapsed time, never
   * answer text; above them the session's checked status line, `ProgressView.headline`) and the owner's
   * Stop button; before the reply that ends the stretch, or at the
   * turn's end, it collapses to a quiet summary line with the stretch's steps folded away and no button
   * (never recalled: a recall leaves a notice in the chat). `minIntervalMs`: at most one update this often.
   * Without it there is no progress card: only the messages.
   */
  progressCards: false | { minIntervalMs: number };
  /**
   * Reading an image a message carries (`readAttachment`): the images of the message a turn answers are
   * attached to it, others are opened on demand (the `view_image` tool). An image inside a forwarded
   * bundle is referenced through the bundle (the message in the chat), like the bundle's own. Without it
   * every image stays a placeholder.
   */
  attachmentRead: boolean;
  /**
   * Reading a sticker's bytes (`readSticker`) from a message in the chat that carries it: the sticker
   * library describes each sticker once from them, and `view_image` opens a sticker's frames. Without it
   * stickers stay `[sticker]`.
   */
  stickerRead?: boolean;
  /**
   * Looking a person up in the people directory (`lookupPerson`): their display name. The last name
   * source (`personName`): the platform may refuse it for want of a permission, or keep most people
   * outside the app's contact range (`contactAccess` says which permissions): then everything works as
   * without it.
   */
  contactLookup?: boolean;
  /**
   * Naming people from the member lists of the groups FUSHI is in, which need no directory access
   * (`personName`, `findPeople`, `warmMemberNames`): ahead of the directory for forwarded transcripts,
   * `chat_history` and the owner's sticker card. Only senders already visible are named this way; a
   * group's member list is never shown to a session.
   */
  memberNames?: boolean;
  /**
   * Whether the platform pushes other bots' and apps' messages to FUSHI as live events. Where it doesn't
   * (`false`), fushid polls the history (`readHistory`) of every served group with an alert source listed
   * for it, every `alerts.pollSeconds`, and takes only the bots' messages from it (./alertpoll.ts): people's
   * messages still come live. Absent: pushed, nothing is polled.
   */
  botMessagesPushed?: boolean;
  /**
   * Sending an image FUSHI made (safeguards §2.8): the `images` facet (`ChatAdapter.images`, present
   * exactly when this is set) uploads one, and the `image` form sends it. Without it no image goes out and
   * the `send_image` tool isn't offered. Absent: none.
   */
  imageSend?: boolean;
  /**
   * Whether the chat client may make a link of, or preview, text inside code formatting (safeguards §2.5).
   * `false` says it never does, for the two CommonMark/GFM constructs the core reads as code
   * (src/core/replychecks/coderanges.ts), and the evidence must cover both:
   * - a fenced block: a line of exactly ``` at column 0 (an info string may follow), the lines after it,
   *   and a line of exactly ``` at column 0 closing it;
   * - an inline span: a single backtick, text on the same line, a single backtick.
   * Each must show as code, with nothing in it linked or previewed, where this adapter renders a field as
   * markdown, with the text inside left as written (a renderer that wants backticks inside code escaped
   * can't say it). A message whose code links were left as written carries `strict`: the same text held by
   * the core with code treated as prose. Wherever the adapter shows a field without code formatting (a
   * plain-text fallback, a plain-text field) or reshapes it (cuts it, wraps it in other markup, puts
   * something before its first line), it shows that field's `strict` text instead, as it is.
   * `~~~` fences, longer backtick runs and anything else are never code to the core, whatever the client's
   * dialect. Then a marked session's DM reply leaves the links inside code as written: no client fetches
   * them, and the owner would have to copy one out by hand. Set it only on that evidence (the platform's
   * documentation or a live check), cited where it is set. Absent: `true`, and links inside code are held
   * like any other.
   */
  linksInCode?: boolean;
}

export type ChatKind = "dm" | "group";

interface EventBase {
  /**
   * Stable across redeliveries of the same platform event; the registry dedupes on it. For a message it is
   * derived from the message's own ID, so the same message read back from history dedupes against it.
   */
  dedupId: string;
  /** ISO 8601. */
  receivedAt: string;
}

export interface Attachment {
  kind: "image" | "file" | "audio" | "video";
  /** Opaque reference, internal-ID shaped: what `readAttachment` takes. */
  ref: string;
  name?: string;
}

/** One attachment's bytes, as `readAttachment` read them. */
export interface AttachmentRead {
  /** The message in the chat that carries it. */
  messageId: string;
  /** Who sent that message: FUSHI itself, or someone (person or bot) by internal ID. */
  from: { kind: "own" } | { kind: "other"; senderId: string; tenantId: string };
  /** What the platform says the bytes are (the core checks the bytes themselves). */
  mediaType?: string;
  bytes: Uint8Array;
}

export interface AttachmentReadOptions {
  /** A download longer than this fails with AttachmentTooLarge (nothing past it is kept). */
  maxBytes: number;
  /** Aborting stops the download; it then fails with AdapterError. */
  signal?: AbortSignal;
}

export interface MessageEvent extends EventBase {
  type: "message";
  chatId: string;
  chatKind: ChatKind;
  /** As the platform verified it, never taken from message content. */
  senderId: string;
  senderKind: "user" | "bot";
  /**
   * The sender's display name, where the platform gives one with the message itself (never looked up):
   * the owner's `/fushi alert-source` names a bot found in a chat's history by it.
   */
  senderName?: string;
  tenantId: string;
  messageId: string;
  /** ISO 8601: when the platform says it was sent; moves the chat's cursor for the history read. */
  sentAt?: string;
  /** The thread the message was posted in, if any. */
  threadId?: string;
  /** The message it quote-replies. */
  parentId?: string;
  /** The first message of its reply chain. */
  rootId?: string;
  /** People (and other bots) mentioned, as internal IDs; never FUSHI itself. */
  mentions: string[];
  /**
   * Where each mention (never FUSHI's) stands in `text`, in text order: its `@name` is `text.slice(start,
   * end)`, and `id` the internal ID the platform gave for it (absent when it gave none). The owner's
   * commands read a person argument from here, by position, never by the name text. Absent: no mentions.
   */
  mentionSpans?: MentionSpan[];
  mentionsBot: boolean;
  /**
   * Normalised text: mentions as `@name`, FUSHI's own mention removed, trimmed. For `forward` (a bundle
   * of chat history someone forwarded as one message) the adapter reads the bundle's messages and the text
   * is their transcript (`forwardTranscript` in ./forward.ts, capped), or `FORWARD_UNREADABLE` when they
   * couldn't be read: in a live message, a history read and a message read back alike.
   */
  text: string;
  /**
   * `card`: a card someone sent (an alerting, CI or deploy bot's), its text as the adapter could read it
   * (title, then a line per row; links with their URLs, buttons as `[button: label]`), images as
   * attachments; empty when it had no text. `shared_chat`: a group someone shared (`sharedChat`).
   */
  contentType:
    | "text"
    | "post"
    | "image"
    | "file"
    | "audio"
    | "video"
    | "sticker"
    | "forward"
    | "card"
    | "shared_chat"
    | "other";
  attachments: Attachment[];
  /** A sticker someone sent: its reference, for the sticker library. */
  sticker?: { ref: string; label?: string };
  /**
   * A group someone shared (`contentType: "shared_chat"`): its internal ID, and its name where the adapter
   * knows it. The text says `[shared group: <name or ID>]`. Nothing is read from or joined there.
   */
  sharedChat?: { chatId: string; name?: string };
}

/** One group's row on the `setup_list` card. */
export interface SetupListRow {
  group: GroupMetadata;
  /** Why this group got a setup card when it wasn't from a bot-added event (e.g. an @mention). */
  why?: string;
  /** Internal ID of who @mentioned FUSHI on first contact, when known. */
  mentionedBy?: string;
  /** Display name of who @mentioned FUSHI (outside content: always escaped when rendered). */
  mentionedByName?: string;
  suggestedKind: "team" | "oncall";
  suggestedWhy?: string;
  warning?: string;
  /** This row's own token: a click decides only this group. */
  token: CardToken;
  buttons: CardButton[];
  /** After its decision: shown instead of the buttons. */
  resolved?: string;
}

/** One mention's place in a message's normalised text (`MessageEvent.mentionSpans`). */
export interface MentionSpan {
  /** Offsets into `text`: `[start, end)` covers `@name`. */
  start: number;
  end: number;
  /** Internal ID; absent when the platform didn't give one. */
  id?: string;
}

/** One person as the people directory gives them (`lookupPerson`). */
export interface PersonInfo {
  /** Internal ID. */
  id: string;
  /** Display name; absent when the platform withholds it. */
  name?: string;
}

/** One person a name matched in the member lists of FUSHI's groups (`findPeople`). */
export interface PersonMatch {
  /** Internal ID. */
  id: string;
  /** Their display name in the member list. */
  name: string;
  /** The searched groups (internal IDs) they are a member of. */
  chatIds: string[];
}

/** Whether the directory lookup works, and the platform permissions it lacks (by the platform's names). */
export interface ContactAccess {
  /** `unknown` until the first lookup. */
  state: "unknown" | "ok" | "partial" | "denied";
  missingScopes: string[];
}

/** FUSHI was added to a group. Grants nothing: the group stays unmonitored until the owner allows it. */
export interface BotAddedEvent extends EventBase {
  type: "bot_added";
  chatId: string;
  /** Who added FUSHI, if the platform says. */
  addedBy?: string;
  tenantId: string;
  /** The platform marks the group as shared with other companies. */
  chatIsExternal: boolean;
}

export interface BotRemovedEvent extends EventBase {
  type: "bot_removed";
  chatId: string;
  removedBy?: string;
}

/** People joined a group FUSHI is in; a join from outside your organisation tells the owner at once. */
export interface MembersAddedEvent extends EventBase {
  type: "members_added";
  chatId: string;
  members: { id: string; tenantId: string }[];
}

/** 👍 or 👎 on one of FUSHI's own messages. */
export interface RatingEvent extends EventBase {
  type: "rating";
  chatId: string;
  messageId: string;
  raterId: string;
  rating: "up" | "down";
  action: "added" | "removed";
}

/** Any other reaction on one of FUSHI's own messages (for style memories, T19). */
export interface ReactionEvent extends EventBase {
  type: "reaction";
  chatId: string;
  messageId: string;
  actorId: string;
  /** The platform's name for the reaction. */
  emoji: string;
  action: "added" | "removed";
}

/** `host`: the owner's one-tap answer to a session refused a host outside the allowlist (src/core/network). */
/** `sticker`: the owner's note on a sticker (who a real person in it is, what it means). */
/** `topic`: the owner's answer on a topic card (T11): a suggestion, merge or relate, a nudge, a delete. */
/** `grant`: the owner's answer to an owner session asking to write in a folder outside its own places. */
/** `knowledge`: the owner's answer to a repo-read knowledge doc's change notice (Keep, Make owner-only). */
/** `research`: the owner's answer to a tainted owner session's research card (Run all, No; safeguards §5). */
/**
 * `leftovers`: the owner's answer to the card listing process groups the last fushid's sessions may have
 * left (End, Leave them; safeguards §7 step 4).
 */
export type CardPurpose =
  | "approval"
  | "stop"
  | "setup"
  | "check"
  | "controls"
  | "host"
  | "sticker"
  | "topic"
  | "coding"
  | "skills"
  | "metrics"
  | "evals"
  | "repos"
  | "upgrade"
  | "grant"
  | "knowledge"
  | "research"
  | "leftovers"
  | "trust";

/**
 * What a card button carries back. Only `fushid` makes cards with buttons; the core checks every value
 * against the registry (src/core/adapter/cards.ts) before acting on it, never trusting the card.
 */
export interface CardActionValue {
  purpose: CardPurpose;
  /** The approval, session, chat or check the card is about. */
  refId: string;
  /** The approval's action hash, or the hash of the token's own fields. */
  hash: string;
  nonce: string;
  /** Which button: `approve`, `deny`, `stop`, `allow_oncall`, … */
  choice: string;
}

/** A verified click on a card button; the platform authenticated the clicker. */
export interface CardActionEvent extends EventBase {
  type: "card_action";
  chatId: string;
  messageId: string;
  actorId: string;
  tenantId: string;
  value: CardActionValue;
  /**
   * A card form's fields as submitted with the click (the sticker card): `text` by field name (cut to 1000
   * characters), `people` the people picked in a person field, as internal IDs (a pick the adapter couldn't
   * map is left out); `lists` a multi-select's picks by field name: groups as internal chat IDs, people
   * as internal person IDs (picks that couldn't be mapped left out).
   */
  input?: { text: Record<string, string>; people: Record<string, string>; lists?: Record<string, string[]> };
}

/**
 * A verified click on the bot menu, with the item's key. FUSHI uses no bot menu (the controls card replaces
 * it, owner decision): a click is audited and ignored (`no-menu`).
 */
export interface BotMenuEvent extends EventBase {
  type: "bot_menu";
  actorId: string;
  tenantId: string;
  key: string;
}

export type AdapterEvent =
  | MessageEvent
  | BotAddedEvent
  | BotRemovedEvent
  | MembersAddedEvent
  | RatingEvent
  | ReactionEvent
  | CardActionEvent
  | BotMenuEvent;

export type EventSink = (event: AdapterEvent) => void;

/** Where to post. A reply goes only to the chat named here; the adapter refuses anything else. */
export type SendTarget =
  | {
      kind: "chat";
      chatId: string;
      /** Quote-reply this message; it must belong to `chatId`. */
      replyTo?: string;
      /** Post the reply in `replyTo`'s thread. */
      inThread?: boolean;
    }
  | {
      /** To a person by ID (capability `dmByPersonId`): the result's `chatId` is the DM it landed in. */
      kind: "dm";
      personId: string;
    };

/** The fields a card with buttons needs; issued and recorded by `fushid` (./cards.ts). */
export interface CardToken {
  purpose: CardPurpose;
  refId: string;
  hash: string;
  nonce: string;
}

export interface CardButton {
  label: string;
  choice: string;
  style?: "default" | "primary" | "danger";
}

export type StatusState = "working" | "done" | "stopped" | "failed";
/** What the controls card shows: the daemon's state as the console names it, or `down` after a clean shutdown. */
/** `replaced`: a newer card (the next fushid start's) took over; shown as a muted line with no button. */
export type ControlsState = "running" | "stopped" | "limited" | "adapter_disconnected" | "down" | "replaced";
export type AckSignal = "seen" | "done" | "picked_up";
export type ReactEmoji = "laugh" | "thanks" | "agree" | "love" | "clap" | "party" | "fire" | "thinking";

export interface GroupMetadata {
  chatId: string;
  name: string;
  memberCount: number;
  /** Members whose tenant isn't the given home tenant, plus 1 when the platform marks the group external. */
  outsideMembers: number;
  /** Other bots in the group (FUSHI excluded). */
  otherBotCount: number;
  /** Other bots by internal ID, where the platform lists them. */
  botMembers: string[];
  /** The name of whoever added FUSHI, when asked for and listed. */
  addedByName?: string;
  /**
   * The group's owner as an internal ID comparable with `acl.owner.id` and `adapter.botId()`, when the
   * platform reports one and its ID type maps reliably; absent otherwise (fail closed).
   */
  ownerId?: string;
  /** True when the platform marks the group external or belonging to another tenant; absent when internal. */
  external?: boolean;
}

/**
 * How a decided approval card ended: `approved`, `denied` (by the owner), `expired` (no decision in time),
 * `cancelled` (a stop, a kill, a restart, a change that made a new card, or an outcome that didn't apply).
 */
export type ApprovalOutcome = "approved" | "denied" | "expired" | "cancelled";

/** A `details` card's text fields held with code treated as prose (`OutboundMessage` details `strict`). */
export interface StrictDetails {
  title: string;
  summary: string;
  sections: { title: string; body: string }[];
}

/** A semantic message: the model (or `fushid`) picks the form, the adapter renders it. */
export type OutboundMessage =
  | {
      form: "text";
      text: string;
      mention?: string[];
      /**
       * `text` held with its code treated as prose (`Capabilities.linksInCode`): present when `text` left
       * links inside code as written. Shown instead of `text`, verbatim, wherever code doesn't render.
       */
      strict?: string;
      /**
       * One of fushid's closed templates (`fixedText`, src/core/replychecks/fixed.ts): the outbox records it
       * on the row, so the line reads back clean, and takes it off before the message is stored or sent.
       * An adapter never sees it.
       */
      fixed?: string;
    }
  | {
      form: "status";
      title: string;
      text: string;
      state: StatusState;
      /** A Stop button; only the owner's click counts. */
      stop?: CardToken;
    }
  | {
      form: "details";
      title: string;
      summary: string;
      sections: { title: string; body: string }[];
      /**
       * The card's text held with its code treated as prose (`Capabilities.linksInCode`): present when a
       * field left links inside code as written. Shown instead, field by field, wherever code doesn't render.
       */
      strict?: StrictDetails;
    }
  | {
      form: "approval";
      title: string;
      summary: string;
      /** The exact recorded action, as shown to the owner. */
      action: string;
      reasons: string[];
      token: CardToken;
      buttons: CardButton[];
      /** After a decision: shown instead of the buttons. */
      resolved?: string;
      /** After a decision: how it ended, which colours the card (approved green, denied red, else grey). */
      outcome?: ApprovalOutcome;
      /**
       * One of fushid's closed cards (`FIXED_CARDS`, src/core/replychecks/fixed.ts): the outbox records it on
       * the row, so the card reads back clean, and takes it off before the message is stored or sent. An
       * adapter never sees it.
       */
      fixed?: string;
    }
  | {
      /**
       * The group setup card (T18, the owner's DM only): what FUSHI knows of a group it was added to, from
       * metadata only, and the owner's choice (Allow as oncall, Allow as team, Ignore, Leave group). With
       * `answer` it is `/fushi allow`'s card instead: whom FUSHI answers there, a person picker offering
       * the group's members (`answer.candidates`, internal IDs; `selected` picked already), submitted by
       * the `save` button as the form field ANSWER_FIELD; the other buttons sit outside the form.
       */
      form: "setup";
      group: GroupMetadata;
      addedBy?: string;
      /** Why this group got a setup card when it wasn't from a bot-added event (e.g. an @mention). */
      why?: string;
      /** Internal ID of who @mentioned FUSHI on first contact, when known. */
      mentionedBy?: string;
      /** Display name of who @mentioned FUSHI (outside content: always escaped when rendered). */
      mentionedByName?: string;
      suggestedKind: "team" | "oncall";
      /** Why that kind is suggested ("the name says incident"). */
      suggestedWhy?: string;
      warning?: string;
      answer?: { candidates: string[]; selected: string[] };
      token: CardToken;
      buttons: CardButton[];
      resolved?: string;
    }
  | {
      /**
       * One card for several groups that need a setup decision at once (T18: three or more, at first setup
       * or after several were added while fushid was down), in the owner's DM only: a row per group with the
       * setup card's facts and that row's own buttons and token (Oncall, Team, Ignore, Leave); a decided
       * row shows its outcome instead. A long list is sent as several cards (`part`).
       */
      form: "setup_list";
      rows: SetupListRow[];
      /** This card's place when the list is split: `{ index: 1, of: 2 }`. */
      part?: { index: number; of: number };
    }
  | {
      /**
       * The controls card, the owner's DM's top notice (or pinned there) and edited in place: FUSHI's state
       * and a Stop or Start button (only the owner's click counts; none once `down` or `replaced`). Made by
       * `fushid` only; each start posts a new one and edits the one before to `replaced`.
       */
      form: "controls";
      state: ControlsState;
      /** The status line, e.g. `Running · 1 working · 2 warm` or `Stopped since 14:05`. */
      status: string;
      /**
       * The kill switch's confirmation card (T18) instead: its own title (`FUSHI stopped`) and the lines
       * naming what the stop did, under the status line; its button is `start` (`start all`).
       */
      title?: string;
      lines?: string[];
      token: CardToken;
      buttons: CardButton[];
    }
  | {
      /** The live check's test card: one button, one collapsed section. */
      form: "check";
      text: string;
      token: CardToken;
      buttons: CardButton[];
    }
  | { form: "ack"; on: string; signal: AckSignal }
  | { form: "react"; on: string; emoji: ReactEmoji }
  | { form: "sticker"; sticker: string }
  | {
      /**
       * One image FUSHI uploaded (capability `imageSend`): `image` is the handle the adapter's
       * `images.uploadImage` returned, opaque to the core and never shown to a session (safeguards §2.8).
       * No caption, buttons or card around it; it can't be edited.
       */
      form: "image";
      image: string;
      /**
       * fushid's own facts, kept on the outbox row and never rendered: the sha256 of the bytes uploaded,
       * and whether the session that made it had read outside content (`/fushi send` names that).
       */
      sha256?: string;
      outside?: boolean;
    }
  | {
      /**
       * The owner's sticker card (fushid's own, the owner's DM only): what the sticker library knows of
       * one sticker, suggestions, and a form for who a real person in it is and what it means. Nothing is
       * saved until the owner's Save.
       */
      form: "sticker_card";
      title: string;
      /** The library's description, the sticker's caption, the owner's earlier note. */
      description: string;
      caption?: string;
      /** Suggestions shown as hints (never saved by themselves). */
      suggestions: string[];
      /** Ask who the person is (a person picker and a name field). */
      askPerson: boolean;
      /** Prefilled values: the name field, the picker (internal person ID), the explanation. */
      prefill: { name?: string; person?: string; explanation?: string };
      /** The people the picker offers (internal IDs): the suggested ones and the owner. */
      candidates: string[];
      /**
       * "Also OK to send in / to", on a card that asks who the person is: the groups FUSHI is in (by name)
       * and people (a person picker where the platform can offer them, else names typed as `Name` or
       * `Name (group name)`), beyond the chats the person is in. `allowed` is what the label holds now.
       */
      audience?: {
        groups: Array<{ chatId: string; name: string }>;
        people: string[];
        allowed: { groups: string[]; people: Array<{ id: string; name?: string }> };
      };
      token: CardToken;
      buttons: CardButton[];
      /** After a decision: shown instead of the form and buttons. */
      resolved?: string;
    };

export type OutboundForm = OutboundMessage["form"];

/** The form field of `/fushi allow`'s card (a `setup` card with `answer`): the people FUSHI answers there. */
export const ANSWER_FIELD = "people_answer";

/** One group FUSHI is a member of (`listGroups`). */
export interface GroupListing {
  chatId: string;
  name: string;
}

export interface SendOptions {
  /** Passed to the platform's own dedup where it has one (T9's outbox key). */
  idempotencyKey?: string;
}

export interface Sent {
  /** The posted message (for reactions: the message reacted to). */
  messageId: string;
  chatId: string;
  /** For an `ack` or `react` sent as a reaction: what `unreact` takes to remove it again. */
  reaction?: ReactionHandle;
}

/** One reaction FUSHI added, as the platform names it: `unreact` removes exactly this one. */
export interface ReactionHandle {
  chatId: string;
  /** The message the reaction is on. */
  messageId: string;
  /** The platform's ID for the reaction itself (opaque to the core). */
  reactionId: string;
}

/**
 * What a progress card shows: activity, in every chat. It is not a reply and never carries the answer or
 * the model's thinking: the answer goes out as its own message. The one exception is `headline`.
 */
export interface ProgressView {
  /**
   * One short line: the sanitised steps so far and the elapsed time (`Read file ×2 · git log · 12 s`),
   * every label sanitised like a step.
   */
  activity: string;
  /**
   * The session's own status line (`session_note`'s `now`, at most 120 characters), shown above the
   * activity as plain text: the only model text a card carries. It passed the checks a DM reply gets and
   * the known-secret check; cards are never in groups. Absent until the session sets one.
   */
  headline?: string;
}

/** How the stretch of a turn behind a progress card ended (`done` also when a reply ended it). */
export type ProgressOutcome = "done" | "stopped" | "failed";

/** One thing the session did during the turn, for the card's collapsed steps list. */
export interface ProgressStep {
  /**
   * The call's sanitised label, the same in every chat: the tool (`Read file`, `Web search`,
   * `code_search`, `Subagent: Explore`) or a shell command's programs and subcommands (`git log | rg`);
   * never an argument, path, URL, hash, ID or quoted string.
   */
  label: string;
}

/** What a progress card collapses to once its segment (the work before a reply, or the turn's rest) ended. */
export interface ProgressSummary {
  outcome: ProgressOutcome;
  /** One quiet line: `✓ Done · read 2 files · ran 1 search · 42 s`. */
  line: string;
  /**
   * The turn's own summary when this card is its last (fushid's facts, never model text):
   * `Turn: 1 h 5 min · 2 commits · pushed fushi/retry`, a failed push, why it stopped.
   */
  turn?: string;
  /** What the session did, oldest first, capped. */
  steps: ProgressStep[];
  /** Steps left out past the cap. */
  more: number;
}

/** What a live progress card carries besides its view. */
export interface ProgressOptions {
  /** The Stop button's token (purpose `stop`, the session's ID): only the owner's click counts. */
  stop?: CardToken;
  /** Reply to this message of the chat with the card (capability `threads` for `inThread`). */
  replyTo?: string;
  /** Post the card in `replyTo`'s thread. */
  inThread?: boolean;
}

/** One open progress card, as `openProgress` returned it; `ref` is the adapter's own (opaque to the core). */
export interface ProgressHandle {
  chatId: string;
  messageId: string;
  ref: string;
}

/** A group's members as the platform lists them, for the membership check. */
export type Membership =
  | { kind: "dm"; peerId: string }
  | {
      kind: "group";
      botIsMember: boolean;
      memberCount: number;
      /** The members by internal ID, where the platform lists them (the sticker send rule needs them). */
      memberIds?: string[];
      /** Member count per tenant (internal IDs). */
      memberTenants: Record<string, number>;
      /** The platform marks the group as shared with other companies. */
      external: boolean;
    };

export interface LookupOptions {
  /** Use a cached lookup at most this old; 0 forces a fresh one. */
  maxAgeMs?: number;
}

/**
 * One history read: the newest (or, with `order: "oldest"`, the oldest) `limit` messages sent in `[since,
 * until]`, both ends included, to the millisecond (`ChatAdapter.readHistory`).
 */
export interface HistoryOptions {
  /** The chat's kind, as the core knows it (allowlisted groups, the owner's DM). */
  chatKind: ChatKind;
  since: Date;
  until: Date;
  limit: number;
  /** Which end of the window `limit` keeps: the newest (default) or the oldest messages. */
  order?: "newest" | "oldest";
  /** Also return FUSHI's own messages in the window (`HistoryRead.own`), counted in `limit`. */
  includeOwn?: boolean;
}

/** One of FUSHI's own messages, read back (a quote of it, or `chat_history`). */
export interface OwnMessage {
  messageId: string;
  chatId: string;
  /** ISO 8601. */
  sentAt?: string;
  /** Its text as the platform gives it back (a card's text may be empty). */
  text: string;
  contentType: MessageEvent["contentType"];
  attachments: Attachment[];
  parentId?: string;
  rootId?: string;
}

export interface HistoryRead {
  /** Normalised exactly like live messages (FUSHI's own left out), oldest first. */
  messages: MessageEvent[];
  /** With `includeOwn`: FUSHI's own messages in the window, oldest first. */
  own?: OwnMessage[];
  /** More messages were sent in the window than `limit`; the ones past it (by `order`) were not read. */
  more: boolean;
  /** Messages read but left out: deleted, system messages, or a sender whose ID couldn't be mapped. */
  skipped: number;
}

/** One message read back by ID (`readMessage`): someone's, normalised like a live one, or FUSHI's own. */
export type ReadBack = { kind: "other"; message: MessageEvent } | { kind: "own"; message: OwnMessage };

/** How a started adapter tells the lifecycle its connection dropped or came back (`AdapterLink`). */
export interface ConnectionLink {
  connected(): void;
  /** `error` never holds a secret value. */
  disconnected(error?: string): void;
}

/** Connection state for the lifecycle: `connected` false with an error is `adapter_disconnected`. */
export interface ConnectionState {
  connected: boolean;
  error?: string;
}

/** The image types FUSHI uploads: what fushid re-encoded (src/core/adapter/imagesend.ts). */
export type UploadImageType = "image/png" | "image/jpeg";

/**
 * The `images` facet (capability `imageSend`, genericity §4.1.4): uploading an image FUSHI will send. The
 * core hands it bytes it read, checked and re-encoded itself, and sends the handle back as the `image` form.
 */
export interface ImagesFacet {
  /**
   * Uploads `bytes` (of type `mediaType`, by their signature) for use in messages, and returns a handle for
   * the `image` form: opaque to the core, internal-ID shaped. Throws AdapterError on failure, SendRefused
   * for bytes the platform won't take (its size or resolution limits).
   */
  uploadImage(
    bytes: Uint8Array,
    mediaType: UploadImageType,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
}

/**
 * A chat adapter. `start` resolves once the first connection attempt finished (connected or not); the
 * adapter then reconnects by itself and reports changes through the lifecycle link.
 */
export interface ChatAdapter {
  /** The internal-ID prefix (its key in the module map). */
  readonly name: string;
  readonly capabilities: Capabilities;
  /** Uploading images FUSHI sends (safeguards §2.8): present exactly when `capabilities.imageSend` is. */
  readonly images?: ImagesFacet;
  start(): Promise<void>;
  stop(): Promise<void>;
  connection(): ConnectionState;
  /** Sends one message; throws SendRefused for a send the adapter won't make, AdapterError on failure. */
  send(target: SendTarget, message: OutboundMessage, options?: SendOptions): Promise<Sent>;
  /**
   * Whether the platform takes `message` as one send, as this adapter would render it (escaped, with its
   * chrome): its byte budget, length, block or button limits. Pure: no I/O, no state changed. A message it
   * says fits isn't refused by `send` for its size; one it says doesn't is. The core splits or refuses a
   * message that doesn't fit, before sending; it never cuts one. The core's own caps (a post card's
   * characters, a setup list's rows) are policy and stay in the core: this answers only for the platform.
   */
  fits(message: OutboundMessage): Fit;
  /**
   * Lines (1-based) of `text` its renderer shows as code beyond the core's own detector
   * (src/core/replychecks/checks.ts `fencedCodeLine`). Union: the group code check holds a reply when the
   * core's detector or this one finds a line, so an adapter may only add lines, never remove one; numbers
   * outside the text's lines are ignored. Pure. Absent: the core's detector alone.
   */
  extraCodeLines?(text: string): readonly number[];
  /**
   * Links its renderer makes in `text` beyond the core's own finder (src/core/replychecks/links.ts), each as
   * it appears in the text. Union: they lose their query strings and fragments (or are defanged) as the
   * core's do, so an adapter may only add links, never remove one; a string not in the text is ignored.
   * Pure. Absent: the core's finder alone.
   */
  extraLinks?(text: string): readonly string[];
  /**
   * Removes a reaction FUSHI added (`Sent.reaction`, capability `reactions`); throws AdapterError on
   * failure. Only FUSHI's own reactions can be removed.
   */
  unreact(handle: ReactionHandle): Promise<void>;
  /** Replaces one of FUSHI's own messages in `chatId` with `message` (same form). */
  edit(chatId: string, messageId: string, message: OutboundMessage): Promise<void>;
  membership(chatId: string, options?: LookupOptions): Promise<Membership>;
  /** Metadata only (name, counts, bots); never the group's messages. */
  groupMetadata(chatId: string, homeTenant: string, addedBy?: string): Promise<GroupMetadata>;
  /**
   * FUSHI's own internal ID on this platform when known, comparable with `GroupMetadata.ownerId`; absent
   * when the adapter doesn't know its own ID yet (fail closed).
   */
  botId?(): string | undefined;
  leaveGroup(chatId: string): Promise<void>;
  /**
   * Every group FUSHI is a member of (names only, never members or messages), for the owner's
   * `/fushi groups` and the setup cards at first setup (T18). Throws AdapterError on failure. Optional: an
   * adapter without it lists only the groups the registry knows.
   */
  listGroups?(): Promise<GroupListing[]>;
  /**
   * The chat's recent messages (capability `historyRead`); throws AdapterError on failure or without it.
   * Exact: every message returned (and every one of FUSHI's own) was sent in `[since, until]` to the
   * millisecond, and `limit` counts only those. An adapter whose platform takes a coarser window reads
   * wider and trims; the core never trims after it.
   */
  readHistory(chatId: string, options: HistoryOptions): Promise<HistoryRead>;
  /**
   * Whether the platform's endpoint answers at all (any answer means the network and a VPN work), within a
   * few seconds; never throws. When a chat's history keeps failing to read, the owner's notice says the
   * network or a VPN may be down if it doesn't (./backfill.ts). Absent: unknown, the notice doesn't say.
   */
  reachable?(): Promise<boolean>;
  /**
   * One message of `chatId` by its ID (capability `historyRead`): undefined when it isn't in that chat (the
   * platform says it belongs to another), was deleted, or its sender can't be mapped. Throws AdapterError
   * on failure or without the capability. Never reads another chat's message.
   */
  readMessage(
    chatId: string,
    messageId: string,
    options?: { chatKind?: ChatKind },
  ): Promise<ReadBack | undefined>;
  /**
   * One image a message of `chatId` carries (capability `attachmentRead`), by the reference its attachment
   * names: undefined when the reference is another adapter's or malformed, its message isn't in `chatId`
   * (the platform says where it is, never the caller), was deleted, or doesn't carry it. Throws
   * AttachmentTooLarge past `maxBytes`, AdapterError on any other failure or without the capability.
   * Never reads another chat's message.
   */
  readAttachment(
    chatId: string,
    ref: string,
    options: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined>;
  /**
   * The sticker `stickerRef` as message `messageId` of `chatId` carries it (capability `stickerRead`):
   * undefined when the message isn't in `chatId` (the platform says), was deleted, or isn't that sticker.
   * Throws AttachmentTooLarge past `maxBytes`, AdapterError on any other failure.
   */
  readSticker?(
    chatId: string,
    messageId: string,
    stickerRef: string,
    options: AttachmentReadOptions,
  ): Promise<AttachmentRead | undefined>;
  /**
   * One person from the people directory (capability `contactLookup`), cached by the adapter. Undefined
   * when unknown or not allowed (a missing permission is recorded in `contactAccess`, logged once). Never
   * throws.
   */
  lookupPerson?(personId: string): Promise<PersonInfo | undefined>;
  /** What `lookupPerson` found it may do (capability `contactLookup`). */
  contactAccess?(): ContactAccess;
  /**
   * A person's display name, for naming someone already visible to the caller (a sender, a mention, a
   * sticker's first sender), never for listing anyone (capability `memberNames`): the member list of
   * `chatId` when it is a group FUSHI is in (fetched when not cached), then the member lists of FUSHI's
   * other groups already cached, then names the adapter learnt from messages, then the directory.
   * Undefined when nobody gives one. Never throws.
   */
  personName?(personId: string, options?: { chatId?: string }): Promise<string | undefined>;
  /**
   * The people of the groups `chatIds` (groups FUSHI is in; others are skipped) whose display name is
   * `name`, ignoring case and spacing (capability `memberNames`). For the owner's own card only. Never
   * throws.
   */
  findPeople?(name: string, chatIds: readonly string[]): Promise<PersonMatch[]>;
  /** Fetches the member names of these groups FUSHI is in, where not cached (capability `memberNames`). */
  warmMemberNames?(chatIds: readonly string[]): Promise<void>;
  /** Shows one of FUSHI's own messages as `chatId`'s top notice (capability `topNotice`); throws if refused. */
  setTopNotice(chatId: string, messageId: string): Promise<void>;
  /** Pins one of FUSHI's own messages in `chatId` (capability `pins`). */
  pin(chatId: string, messageId: string): Promise<void>;
  /** Unpins one of FUSHI's own messages in `chatId` (capability `pins`); throws AdapterError on failure. */
  unpin(chatId: string, messageId: string): Promise<void>;
  /** The messages pinned in `chatId`, newest first (capability `pins`). */
  pinnedMessages(chatId: string): Promise<string[]>;
  /**
   * Sends a live progress card into `chatId` (capability `progressCards`) showing `view` (activity only)
   * and, with `options.stop`, a Stop button carrying that token, kept on every update and gone once the
   * card is closed. Throws SendRefused without the capability.
   */
  openProgress(chatId: string, view: ProgressView, options?: ProgressOptions): Promise<ProgressHandle>;
  /** Shows `view` on an open card (only what changed is sent); throws AdapterError on failure. */
  updateProgress(handle: ProgressHandle, view: ProgressView): Promise<void>;
  /**
   * Ends the card (only FUSHI's own open cards): streaming off, then, where the platform can replace a
   * card, it becomes `summary` (the quiet line and the steps in a collapsed section); elsewhere it stays as
   * last shown. Never removed. Throws AdapterError when the replacement failed.
   */
  closeProgress(handle: ProgressHandle, summary: ProgressSummary): Promise<void>;
}

/** `ChatAdapter.fits`: the platform takes the message as one send, or why not (shown to whoever wrote it). */
export type Fit = { ok: true } | { ok: false; reason: string };

/**
 * The core's stand-ins for a mention while it parses an owner command (src/core/commands/parse.ts): U+E000
 * and U+E001, private-use characters nobody types. An adapter drops them from every message's text before
 * it marks mentions (`MessageEvent.text`, M7), so no typed text can pass for a mention.
 */
const MENTION_STAND_INS = /[\uE000\uE001]/g;

/** `text` without the core's mention stand-ins (`MENTION_STAND_INS`): what an adapter hands the core. */
export function withoutStandIns(text: string): string {
  return text.replace(MENTION_STAND_INS, "");
}

/** What the adapter keeps in the registry: FUSHI's own messages and the stickers it may send. */
export interface AdapterStore {
  recordOwnMessage(m: { messageId: string; chatId: string; form: OutboundForm; at: Date }): void;
  ownMessage(messageId: string): { chatId: string; form: OutboundForm } | undefined;
  stickerKnown(ref: string): boolean;
}

/** What a module's `create` is handed: the secrets, its registry store, the event sink and the lifecycle link. */
export interface AdapterCreateOptions {
  /** The loaded secrets (names to values); the adapter reads only its own `requiredSecrets` and optional ones. */
  secrets: ReadonlyMap<string, string>;
  store: AdapterStore;
  sink: EventSink;
  link: ConnectionLink;
  log: (message: string) => void;
}

/**
 * One chat adapter as fushid wires it (genericity §4.0): a first-party module in the static module map that
 * fushid's entry point builds from imports (src/daemon/modules.ts); tests pass their own. No loader, no
 * global registry.
 */
export interface AdapterModule {
  /** The internal-ID prefix; equal to its key in the module map. */
  readonly name: string;
  /** Secret names it needs before it may start; never their values. Also never passed to a child. */
  readonly requiredSecrets: readonly string[];
  /** Other environment variables that must never reach a child (its platform's own credential names). */
  readonly secretEnvPatterns: readonly RegExp[];
  /** The adapter, not started; throws (without a secret value) when a secret is malformed. */
  create(o: AdapterCreateOptions): ChatAdapter;
  /**
   * What `fushi init` needs to set this adapter up (genericity §5.2). Optional: without it, init asks for each
   * of `requiredSecrets` by name, hidden, and verifies nothing before storing them.
   */
  readonly init?: AdapterInit;
}

/** One value `fushi init` stores in the secrets file for an adapter. */
export interface AdapterSetting {
  /** Its name in the secrets file. */
  name: string;
  /** The question, e.g. "App secret". */
  label: string;
  /**
   * A credential: typed with echo off and never printed, not even as the current value. Not hidden: an
   * identifier shown as typed (it still lives in the owner-only secrets file, beside the credential).
   */
  hidden: boolean;
  /** Absent from the file is fine (the adapter has a default); an empty answer leaves it out. */
  optional?: boolean;
  /** What an empty answer means, for an optional one, e.g. "the SDK's default". */
  emptyMeans?: string;
  /** Why the value can't be used, or undefined; never quotes the value. */
  check?(value: string): string | undefined;
}

/** The result of an adapter's read-only credentials check. */
export type CredentialCheck = { ok: true; bot?: string } | { ok: false; reason: string };

/** An adapter module's part of `fushi init`: how to make the app, what it stores, how to check it. */
export interface AdapterInit {
  /** The platform's name as the owner knows it. */
  readonly title: string;
  /** Making the app on the platform, one line per step. */
  guide(): string[];
  /** The app permissions FUSHI uses, and why. */
  scopes(): Array<{ name: string; why: string }>;
  /** Every value stored in the secrets file, in the order asked; covers every one of `requiredSecrets`. */
  settings(): readonly AdapterSetting[];
  /**
   * One read-only call with these values: nothing sent, nothing changed on the platform. The bot's name when
   * the platform gives one; a failure's reason never holds a secret value.
   */
  verify?(values: ReadonlyMap<string, string>, o: { timeoutMs: number }): Promise<CredentialCheck>;
}

/** A send the adapter won't make (wrong chat, unknown sticker, not FUSHI's message). Nothing was sent. */
export class SendRefused extends Error {
  override name = "SendRefused";
}

/**
 * The platform refused to post in a thread (`SendTarget.inThread`, `ProgressOptions.inThread`): the chat or
 * the message doesn't take thread replies. The core then posts in the chat itself (owner decision
 * 2026-12-13: a side lane that can't have its thread).
 */
export class ThreadRefused extends SendRefused {
  override name = "ThreadRefused";
}

/** A send's outcome reason for a thread refusal (ChatOut's): what the outbox falls back on. */
export const THREAD_REFUSED = "thread-refused";

/** The platform failed or refused; the message never holds a secret value. */
export class AdapterError extends Error {
  override name = "AdapterError";
}

/** An attachment larger than the read allowed (`AttachmentReadOptions.maxBytes`). */
export class AttachmentTooLarge extends AdapterError {
  override name = "AttachmentTooLarge";
}
