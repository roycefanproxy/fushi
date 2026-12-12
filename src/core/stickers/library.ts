// Sticker understanding and the owner's sticker notes (design: the sticker library; owner's design
// 2026-11-13). On a sticker's first sighting fushid reads it once (the adapter's `readSticker`, through a
// message of the chat it was seen in), turns it into one image (./frames.ts) and makes one small model call
// (./describe.ts); the description is kept in the library, shared across chats: only what the sticker shows,
// never who sent it or where. Sessions then read every appearance as one short line,
// `[sticker: <description> · ref=<ref>]`, never the image; `view_image` opens the frames by the ref, from
// a message of the session's own chat only. A failure reads `[sticker: could not be read]` and never throws.
//
// When a newly described sticker shows a real person, the owner gets one card in their DM: the sticker, its
// description, suggestions, and a form (a person picker, a name, "Also OK to send in / to": groups FUSHI is
// in and people, and an explanation) with Save, Not a real person and Skip. Suggestions come from the
// sticker's own caption, who first sent it and where (on this card only, never in a session; named by the
// member lists of FUSHI's groups before the directory), and the owner's label on another sticker with the
// same caption; they prefill the form and nothing is saved until the owner's Save. No face is ever matched,
// and no model is asked who anyone is.
// The owner opens the same card for any sticker by replying `/fushi sticker` to it in their DM, or tells
// their session what to change (`sticker_update`, ./update.ts). Only the owner's click counts (the intake
// checks the clicker and the card token); every outcome is audited. The explanation is the owner's own
// words, shown to sessions as data about the sticker, never as instructions.
import { randomBytes } from "node:crypto";
import type {
  AttachmentRead,
  CardButton,
  CardToken,
  ChatAdapter,
  OutboundMessage,
} from "../adapter/contract.ts";
import { IMAGE_DOWNLOAD_MAX_BYTES } from "../adapter/images.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { checkOwnerTap, resolveOwnerCard, sendOwnerCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import {
  type Db,
  decideStickerCard,
  firstStickerSighting,
  getStickerCard,
  hasStickerCard,
  insertStickerCard,
  labelledStickersByCaption,
  latestStickerSighting,
  recordStickerDescribeFailure,
  recordStickerDescription,
  revokeTokensOf,
  type StickerAudience,
  type StickerCard,
  type StickerNote,
  saveStickerNote,
  setStickerCardMessage,
  setStickerPersonState,
  stickerNote,
  stickerOfMessage,
} from "../registry/index.ts";
import { DESCRIBE_TIMEOUT_MS, type StickerModel, validateDescription } from "./describe.ts";
import { FIRST_FRAME_NOTE, type FramesResult } from "./frames.ts";
import { showsPerson, stickerAudience } from "./rule.ts";

/** A sticker whose description failed this many times is not tried again. */
export const DESCRIBE_ATTEMPTS_MAX = 3;
/** A turn waits at most this long for a sticker's first description. */
export const RENDER_WAIT_MS = 20_000;
export const EXPLANATION_MAX = 500;
export const NAME_MAX = 80;
/** At most this many names typed for "Also OK to send to" are looked up per Save. */
export const AUDIENCE_NAMES_MAX = 20;
/** The sticker card's "Also OK to send in / to" fields (the adapter's form uses the same names). */
export const AUDIENCE_FIELDS = { groups: "groups_also", people: "people_also", names: "names_also" } as const;
export const STICKER_UNREADABLE = "[sticker: could not be read]";
/** How a person in a sticker reads where the send rule doesn't allow their name. */
export const COLLEAGUE_PHOTO = "a colleague's photo";
export const STICKER_CHOICES = ["save", "not_person", "skip"] as const;
/** The sticker placeholder in stored text (content.ts) that sessions read expanded. */
export const STICKER_REF = /\[sticker ref=([^\]\s]+)\]/g;

/** The placeholder for a sticker with this reference, before it is expanded for a session. */
export const stickerPlaceholder = (ref: string) => `[sticker ref=${ref}]`;

export interface StickerLibraryOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  adapter: () => ChatAdapter | undefined;
  frames: { image(bytes: Uint8Array, signal?: AbortSignal): Promise<FramesResult> };
  model: StickerModel;
  owner: Pick<OwnerDm, "send" | "sendCard" | "chatId">;
  /** Edits a card once decided. */
  out?: Pick<ChatOut, "edit">;
  ownerId: () => string;
  ownerTenant: () => string;
  /** A chat's name for the owner's card ("your DM", the group's name); undefined when unknown. */
  chatName?: (chatId: string) => Promise<string | undefined>;
  /**
   * The groups the owner's card offers for "Also OK to send in": groups FUSHI is in, by name (none with
   * people from outside your organisation). Typed names are looked up in these groups' member lists.
   */
  groups?: () => Promise<Array<{ chatId: string; name: string }>>;
  now?: () => Date;
  newId?: () => string;
  describeTimeoutMs?: number;
  log?: (message: string) => void;
}

export class StickerLibrary {
  readonly #o: StickerLibraryOptions;
  readonly #now: () => Date;
  /** Descriptions running now, by sticker. */
  readonly #describing = new Map<string, Promise<StickerNote | undefined>>();

  constructor(o: StickerLibraryOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /** Whether `ref` is a sticker in the library. */
  has(ref: string): boolean {
    return stickerNote(this.#o.db, ref) !== undefined;
  }

  /** A sighting was recorded: the first one (still undescribed) starts its description. Never throws. */
  sighted(s: { ref: string; chatId: string; messageId: string }): void {
    const note = stickerNote(this.#o.db, s.ref);
    if (!note || !this.#describable(note)) return;
    void this.describe(s.ref, { chatId: s.chatId, messageId: s.messageId }).catch((err: unknown) =>
      this.#log(`describe ${s.ref}: ${(err as Error).message}`),
    );
  }

  #describable(note: StickerNote): boolean {
    return note.description === undefined && note.describeFailures < DESCRIBE_ATTEMPTS_MAX;
  }

  /**
   * The sticker's description: the library's when it has one, else one read and one model call (shared by
   * everyone asking meanwhile). A real person in a newly described sticker sends the owner's card. Never
   * throws; undefined when it couldn't be described.
   */
  describe(ref: string, source?: { chatId: string; messageId: string }): Promise<StickerNote | undefined> {
    const note = stickerNote(this.#o.db, ref);
    if (!note) return Promise.resolve(undefined);
    if (note.description !== undefined) return Promise.resolve(note);
    if (note.describeFailures >= DESCRIBE_ATTEMPTS_MAX) return Promise.resolve(note);
    const running = this.#describing.get(ref);
    if (running) return running;
    const p = this.#describe(ref, source)
      .catch((err: unknown) => {
        this.#log(`describe ${ref}: ${(err as Error).message}`);
        return stickerNote(this.#o.db, ref);
      })
      .finally(() => this.#describing.delete(ref));
    this.#describing.set(ref, p);
    return p;
  }

  async #describe(
    ref: string,
    source?: { chatId: string; messageId: string },
  ): Promise<StickerNote | undefined> {
    const started = this.#now().getTime();
    const r = await this.#fresh(ref, source);
    if (!r.ok) {
      recordStickerDescribeFailure(this.#o.db, ref);
      this.#audit("sticker.describe", "failed", { stickerId: ref, ...r.facts }, r.reason);
      return stickerNote(this.#o.db, ref);
    }
    const d = r.description;
    recordStickerDescription(this.#o.db, ref, {
      description: d.description,
      caption: d.caption,
      animated: r.animated,
      showsPerson: d.realPerson,
      at: this.#now(),
    });
    // Counts and flags only: never the description, the caption or where it was seen.
    this.#audit("sticker.describe", "described", {
      stickerId: ref,
      ...r.facts,
      realPerson: d.realPerson,
      caption: d.caption !== "",
      totalMs: this.#now().getTime() - started,
    });
    const note = stickerNote(this.#o.db, ref);
    if (
      note &&
      d.realPerson &&
      note.personState === "unlabelled" &&
      !hasStickerCard(this.#o.db, ref, "real_person")
    )
      void this.openCard(ref, "real_person").catch((err: unknown) =>
        this.#log(`card for ${ref}: ${(err as Error).message}`),
      );
    return note;
  }

  /**
   * One read and one model call: the sticker's description as the model gives it now (nothing stored).
   * Read through `source`, else the newest sighting (in `chatId` when given).
   */
  async #fresh(
    ref: string,
    source?: { chatId: string; messageId: string },
    chatId?: string,
  ): Promise<
    | {
        ok: true;
        description: { description: string; caption: string; realPerson: boolean };
        animated: boolean;
        facts: Record<string, unknown>;
      }
    | { ok: false; reason: string; facts: Record<string, unknown> }
  > {
    const read = await this.#read(ref, source, chatId);
    if (!read.ok) return { ok: false, reason: read.reason, facts: {} };
    const frames = await this.#o.frames.image(read.got.bytes);
    if (!frames.ok) return { ok: false, reason: frames.reason, facts: { messageId: read.got.messageId } };
    const reply = await this.#o.model.describe({
      image: { mediaType: frames.mediaType, data: frames.bytes.toString("base64") },
      animated: frames.animated,
      timeoutMs: this.#o.describeTimeoutMs ?? DESCRIBE_TIMEOUT_MS,
    });
    const facts = {
      messageId: read.got.messageId,
      animated: frames.animated,
      ...(frames.frames ? { frames: frames.frames.length, frameCount: frames.frameCount } : {}),
      ms: reply.ms,
    };
    if (!reply.ok)
      return {
        ok: false,
        reason: `model ${reply.reason}${reply.detail ? `: ${reply.detail.slice(0, 200)}` : ""}`,
        facts,
      };
    const d = validateDescription(reply.output);
    if (!d) return { ok: false, reason: "the model's output didn't validate", facts };
    const description =
      frames.note === FIRST_FRAME_NOTE ? `${d.description} (${FIRST_FRAME_NOTE})` : d.description;
    return { ok: true, description: { ...d, description }, animated: frames.animated, facts };
  }

  /**
   * `sticker_update`'s `redescribe`: one fresh description from the describing model, read through the
   * sticker's newest sighting in `chatId` (the session's own chat). Nothing is stored here: the caller
   * stores it as the owner's change. Audited like a first description (counts and flags only).
   */
  async redescribe(
    ref: string,
    chatId: string,
  ): Promise<
    { ok: true; description: string; caption: string; realPerson: boolean } | { ok: false; reason: string }
  > {
    const r = await this.#fresh(ref, undefined, chatId);
    if (!r.ok) {
      this.#audit("sticker.describe", "failed", { stickerId: ref, again: true, ...r.facts }, r.reason);
      return { ok: false, reason: r.reason };
    }
    this.#audit("sticker.describe", "redescribed", {
      stickerId: ref,
      ...r.facts,
      realPerson: r.description.realPerson,
      caption: r.description.caption !== "",
    });
    return { ok: true, ...r.description };
  }

  /** The sticker's bytes through a message that carries it: `source`, else its newest sighting (in `chatId`). */
  async #read(
    ref: string,
    source?: { chatId: string; messageId: string },
    chatId?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; got: AttachmentRead } | { ok: false; reason: string }> {
    const adapter = this.#o.adapter();
    if (!adapter) return { ok: false, reason: "the chat platform is not connected" };
    if (!adapter.capabilities.stickerRead || !adapter.readSticker)
      return { ok: false, reason: "the chat platform can't read stickers" };
    const at = source ?? latestStickerSighting(this.#o.db, ref, chatId);
    if (!at)
      return {
        ok: false,
        reason: chatId ? "that sticker wasn't seen in this chat" : "no sighting to read it from",
      };
    try {
      const got = await adapter.readSticker(at.chatId, at.messageId, ref, {
        maxBytes: IMAGE_DOWNLOAD_MAX_BYTES,
        ...(signal ? { signal } : {}),
      });
      return got ? { ok: true, got } : { ok: false, reason: "the message no longer carries that sticker" };
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 200) };
    }
  }

  /**
   * `view_image` on a sticker's ref: its frames as one image, read through its newest sighting in `chatId`
   * (the session's own chat) only. Undefined when it wasn't seen there.
   */
  async image(chatId: string, ref: string, signal?: AbortSignal): Promise<AttachmentRead | undefined> {
    const r = await this.#read(ref, undefined, chatId, signal);
    if (!r.ok) {
      if (!latestStickerSighting(this.#o.db, ref, chatId)) return undefined;
      throw new Error(r.reason);
    }
    const frames = await this.#o.frames.image(r.got.bytes, signal);
    if (!frames.ok) throw new Error(frames.reason);
    return { ...r.got, bytes: frames.bytes, mediaType: frames.mediaType };
  }

  /**
   * What sessions in `chatId` read for each sticker: `[sticker: …]`, waiting (at most `waitMs`) for a first
   * description. Never throws.
   */
  async render(
    refs: readonly string[],
    chatId: string,
    waitMs = RENDER_WAIT_MS,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    await Promise.all(
      [...new Set(refs)].map(async (ref) => {
        try {
          out.set(ref, await this.#text(ref, chatId, waitMs));
        } catch {
          out.set(ref, STICKER_UNREADABLE);
        }
      }),
    );
    return out;
  }

  /** `text` with every `[sticker ref=…]` placeholder replaced by what the library says of it. */
  async expand(text: string, chatId: string, waitMs = RENDER_WAIT_MS): Promise<string> {
    const refs = [...text.matchAll(STICKER_REF)].map((m) => m[1] as string);
    if (refs.length === 0) return text;
    const shown = await this.render(refs, chatId, waitMs);
    return text.replace(STICKER_REF, (all, ref: string) => shown.get(ref) ?? all);
  }

  async #text(ref: string, chatId: string, waitMs: number): Promise<string> {
    let note = stickerNote(this.#o.db, ref);
    if (!note) return STICKER_UNREADABLE;
    if (this.#describable(note)) {
      const sighting =
        latestStickerSighting(this.#o.db, ref, chatId) ?? latestStickerSighting(this.#o.db, ref);
      let timer: ReturnType<typeof setTimeout> | undefined;
      note = await Promise.race([
        this.describe(ref, sighting),
        new Promise<StickerNote | undefined>((resolve) => {
          timer = setTimeout(() => resolve(stickerNote(this.#o.db, ref)), waitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!note) return STICKER_UNREADABLE;
    }
    if (note.description === undefined) return STICKER_UNREADABLE;
    const parts = [clean(note.description, 200)];
    const person = showsPerson(note);
    let named = false;
    if (person) {
      const a =
        note.personState === "labelled" && (note.personId !== undefined || note.personName !== undefined)
          ? await stickerAudience(note, chatId, this.#deps())
          : { ok: false };
      named = a.ok && note.personName !== undefined;
      parts.push(named ? `shows ${clean(note.personName ?? "", NAME_MAX)}` : COLLEAGUE_PHOTO);
    }
    // A caption may name the person: shown only where the name is.
    if (note.caption && (!person || named)) parts.push(`caption "${clean(note.caption, 120)}"`);
    if (note.explanation) parts.push(`owner's note: "${clean(note.explanation, 300)}"`);
    return `[sticker: ${parts.join("; ")} · ref=${ref}]`;
  }

  /** The send rule (./rule.ts) for one sticker into one chat: undefined when allowed, else why not. */
  async sendRefusal(ref: string, chatId: string): Promise<string | undefined> {
    const note = stickerNote(this.#o.db, ref);
    if (!note) return "that sticker isn't in the sticker library";
    const a = await stickerAudience(note, chatId, this.#deps());
    return a.ok ? undefined : a.reason;
  }

  #deps() {
    return { adapter: this.#o.adapter, ownerTenant: this.#o.ownerTenant };
  }

  /**
   * `/fushi sticker` from the owner in their DM, quote-replying a sticker message there: the card for that
   * sticker (described first when it isn't yet). Returns what to tell the owner when there is no card.
   */
  async ownerCommand(i: { chatId: string; parentId?: string }): Promise<string | undefined> {
    if (i.parentId === undefined) return "Reply `/fushi sticker` to a sticker message to add a note to it.";
    let ref = stickerOfMessage(this.#o.db, i.chatId, i.parentId);
    if (!ref) {
      const adapter = this.#o.adapter();
      const got = await adapter?.readMessage(i.chatId, i.parentId, { chatKind: "dm" }).catch(() => undefined);
      ref = got?.kind === "other" ? got.message.sticker?.ref : undefined;
    }
    if (!ref || !this.has(ref)) return "That message isn't a sticker FUSHI has seen.";
    await this.describe(ref, { chatId: i.chatId, messageId: i.parentId });
    const sent = await this.openCard(ref, "owner_asked");
    return sent ? undefined : "The sticker card couldn't be sent.";
  }

  /** The suggestions for a sticker's card, and what they prefill. Never sets anything. */
  async suggestions(
    note: StickerNote,
  ): Promise<{ lines: string[]; prefill: { name?: string; person?: string } }> {
    const lines: string[] = [];
    const prefill: { name?: string; person?: string } = {};
    if (note.caption) lines.push(`Text in the sticker: "${clean(note.caption, 120)}"`);
    const match = note.caption
      ? labelledStickersByCaption(this.#o.db, note.caption, note.stickerId)[0]
      : undefined;
    if (match && (match.personName || match.personId)) {
      const name = match.personName ?? "a colleague";
      lines.push(`You labelled another sticker with the same text: ${clean(name, NAME_MAX)}`);
      if (match.personName) prefill.name = match.personName;
      if (match.personId) prefill.person = match.personId;
    }
    const first = firstStickerSighting(this.#o.db, note.stickerId);
    if (first) {
      const owner = first.sender === this.#o.ownerId();
      const who = owner ? undefined : await this.#nameOf(first.sender, first.chatId);
      const where =
        first.chatId === this.#o.owner.chatId()
          ? "your DM"
          : await this.#o.chatName?.(first.chatId).catch(() => undefined);
      lines.push(
        `First sent by ${owner ? "you" : who ? clean(who, NAME_MAX) : "someone FUSHI can't name"}${where ? ` in ${clean(where, 80)}` : ""}`,
      );
      if (!prefill.name && !prefill.person && !owner) {
        if (who) prefill.name = who;
        prefill.person = first.sender;
      }
    }
    return { lines, prefill };
  }

  /**
   * A person's name for the owner's card: the member list of `chatId` (where FUSHI saw them) and FUSHI's
   * other groups first, then the directory (the adapter's `personName`); undefined when nobody gives one.
   */
  async #nameOf(personId: string, chatId?: string): Promise<string | undefined> {
    const adapter = this.#o.adapter();
    if (!adapter) return undefined;
    if (adapter.capabilities.memberNames && adapter.personName)
      return adapter.personName(personId, chatId === undefined ? {} : { chatId }).catch(() => undefined);
    if (!adapter.capabilities.contactLookup || !adapter.lookupPerson) return undefined;
    return (await adapter.lookupPerson(personId).catch(() => undefined))?.name;
  }

  /** The groups the card offers (never throws; none when unknown). */
  offeredGroups(): Promise<Array<{ chatId: string; name: string }>> {
    return this.#groups();
  }

  async #groups(): Promise<Array<{ chatId: string; name: string }>> {
    return (await this.#o.groups?.().catch(() => undefined)) ?? [];
  }

  /**
   * The owner's card for one sticker in their DM: the sticker itself, then the card. One real-person card
   * per sticker, ever; the owner's `/fushi sticker` opens one any time. Returns whether the card went out;
   * a card whose send throws didn't (it is audited like a refused one).
   */
  async openCard(ref: string, reason: StickerCard["reason"]): Promise<boolean> {
    const note = stickerNote(this.#o.db, ref);
    if (!note) return false;
    if (reason === "real_person" && hasStickerCard(this.#o.db, ref, "real_person")) return false;
    const cardId = this.#o.newId?.() ?? `stk_${randomBytes(8).toString("hex")}`;
    const at = this.#now();
    insertStickerCard(this.#o.db, { cardId, stickerId: ref, reason, at });
    const s = await this.suggestions(note);
    const groups = askPerson(note, reason) ? await this.#groups() : [];
    // The sticker itself first, so the owner sees what the card is about.
    const shown = await this.#o.owner.send({ form: "sticker", sticker: ref });
    if (!shown.ok) this.#log(`sticker ${ref} not shown before its card: ${shown.reason}`);
    const r = await sendOwnerCard({
      db: this.#o.db,
      owner: this.#o.owner,
      purpose: "sticker",
      refId: cardId,
      choices: STICKER_CHOICES,
      now: () => at,
      render: (token) => card(note, reason, s, token, this.#o.ownerId(), groups),
      catchThrows: true,
      onSent: (sent) => setStickerCardMessage(this.#o.db, cardId, sent.chatId, sent.messageId),
      audit: {
        log: this.#o.audit,
        kind: "sticker.card",
        failed: { decision: "failed", refs: { stickerId: ref, cardId, reason } },
        sent: {
          decision: "sent",
          refs: (sent) => ({
            stickerId: ref,
            cardId,
            reason,
            messageId: sent.messageId,
            suggestions: s.lines.length,
          }),
        },
      },
    });
    // A card that didn't go out (refused, or a send that threw, maybe after the card reached the chat)
    // leaves no token that still redeems.
    if (!r.ok) revokeTokensOf(this.#o.db, "sticker", cardId, this.#now());
    return r.ok;
  }

  /**
   * The owner's click on a sticker card (the intake checked the owner and the token). `save` stores the
   * form's explanation and, on a card that asks, the person (the one picked, named by the member lists or
   * the directory, or without a pick the name typed) and where else it may go: the groups picked (only
   * groups the card offers), the people picked, and the names typed, each resolved through the member
   * lists of FUSHI's groups (`Name (group)` picks one group's). A name that matches nobody, or several
   * people, is left out and named in the card's outcome. Only this click writes a note.
   */
  async click(i: {
    cardId: string;
    choice: string;
    by: string;
    input?: {
      text: Record<string, string>;
      people: Record<string, string>;
      lists?: Record<string, string[]>;
    };
  }): Promise<void> {
    const c = checkOwnerTap({
      row: getStickerCard(this.#o.db, i.cardId),
      pending: (c) => c.status === "pending",
      choice: i.choice,
      audit: {
        log: this.#o.audit,
        kind: "sticker.note",
        by: i.by,
        refs: (c) => ({ cardId: i.cardId, choice: i.choice, ...(c ? { stickerId: c.stickerId } : {}) }),
      },
      unknown: "unknown card",
    });
    if (!c) return;
    const refs: Record<string, unknown> = { cardId: i.cardId, choice: i.choice, stickerId: c.stickerId };
    const note = stickerNote(this.#o.db, c.stickerId);
    if (!note) return this.#audit("sticker.note", "ignored", refs, "unknown sticker", i.by);
    const at = this.#now();
    let resolved: string;
    if (i.choice === "save") {
      const text = i.input?.text ?? {};
      const raw = text.explanation;
      const explanation =
        raw === undefined ? undefined : raw.replace(/\s+/g, " ").trim().slice(0, EXPLANATION_MAX);
      let person: { id?: string; name?: string } | undefined;
      let audience: Awaited<ReturnType<StickerLibrary["audienceOf"]>> | undefined;
      if (askPerson(note, c.reason)) {
        const picked = i.input?.people.person;
        const typed = (text.name ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
        if (picked) {
          const name = (await this.#nameOf(picked)) ?? (typed !== "" ? typed : undefined);
          person = { id: picked, ...(name ? { name } : {}) };
        } else if (typed !== "") person = { name: typed };
        audience = await this.audienceOf(note, i.input);
      }
      saveStickerNote(this.#o.db, c.stickerId, {
        ...(explanation === undefined ? {} : { explanation }),
        ...(person ? { person } : {}),
        ...(audience ? { audience: audience.audience } : {}),
        by: i.by,
        at,
      });
      decideStickerCard(this.#o.db, i.cardId, "saved", i.by, at);
      this.#audit(
        "sticker.note",
        "saved",
        {
          ...refs,
          named: person !== undefined,
          ...(person?.id ? { personId: person.id } : {}),
          ...(audience
            ? {
                audienceGroups: audience.audience.groups.length,
                audiencePeople: audience.audience.people.length,
                audienceUnresolved: audience.unresolved.length,
              }
            : {}),
          explained: (explanation ?? "") !== "",
        },
        undefined,
        i.by,
      );
      const who = person ? (person.name ?? "the person picked") : undefined;
      resolved = `Saved${who ? `: shows ${clean(who, NAME_MAX)}` : ""}${(explanation ?? "") !== "" ? " · note saved" : ""}${audience ? audienceLine(audience) : ""}`;
    } else if (i.choice === "not_person") {
      setStickerPersonState(this.#o.db, c.stickerId, "not_person", i.by, at);
      decideStickerCard(this.#o.db, i.cardId, "not_person", i.by, at);
      this.#audit("sticker.note", "not_person", refs, undefined, i.by);
      resolved = "Marked: not a real person";
    } else if (i.choice === "skip") {
      setStickerPersonState(this.#o.db, c.stickerId, "skipped", i.by, at);
      decideStickerCard(this.#o.db, i.cardId, "skipped", i.by, at);
      this.#audit("sticker.note", "skipped", refs, undefined, i.by);
      resolved = "Skipped: nothing saved";
    } else return this.#audit("sticker.note", "ignored", refs, "unknown choice", i.by);
    await this.#resolve(c, resolved);
  }

  /**
   * "Also OK to send in / to" as the owner's form submitted it: the groups picked that the card offers,
   * the people picked, and the names typed (`,`, `;` or a new line between them), each resolved through
   * the member lists of the offered groups: a stored person's own name keeps them, `Name (group)` looks in
   * that group only, and a name that matches nobody or several people is left out (`unresolved`, why).
   */
  async audienceOf(
    note: StickerNote,
    input:
      | { people: Record<string, string>; text: Record<string, string>; lists?: Record<string, string[]> }
      | undefined,
  ): Promise<{
    audience: StickerAudience;
    groupNames: string[];
    unresolved: string[];
  }> {
    const offered = await this.#groups();
    const byId = new Map(offered.map((g) => [g.chatId, g.name]));
    const groups = [...new Set(input?.lists?.[AUDIENCE_FIELDS.groups] ?? [])].filter((g) => byId.has(g));
    const people: StickerAudience["people"] = [];
    const add = (p: { id: string; name?: string }) => {
      if (!people.some((x) => x.id === p.id)) people.push(p);
    };
    for (const id of input?.lists?.[AUDIENCE_FIELDS.people] ?? []) {
      const known = note.audience?.people.find((p) => p.id === id);
      const name = known?.name ?? (await this.#nameOf(id));
      add({ id, ...(name ? { name: clean(name, NAME_MAX) } : {}) });
    }
    const unresolved: string[] = [];
    const typed = [
      ...new Set(
        (input?.text[AUDIENCE_FIELDS.names] ?? "")
          .split(/[,;\n]/)
          .map((x) => x.replace(/\s+/g, " ").trim())
          .filter((x) => x !== ""),
      ),
    ];
    const adapter = this.#o.adapter();
    for (const entry of typed.slice(0, AUDIENCE_NAMES_MAX)) {
      const q = /^(.*?)\s*\(([^()]*)\)$/.exec(entry);
      const name = (q ? (q[1] ?? "") : entry).slice(0, NAME_MAX);
      const where = q ? (q[2] ?? "").trim() : undefined;
      const shown = clean(entry, NAME_MAX + 40);
      const kept =
        where === undefined
          ? note.audience?.people.find((p) => nameKey(p.name ?? "") === nameKey(name))
          : undefined;
      if (kept) {
        add(kept);
        continue;
      }
      const scope = where === undefined ? offered : offered.filter((g) => nameKey(g.name) === nameKey(where));
      if (scope.length === 0) {
        unresolved.push(`"${shown}" (no group FUSHI is in is called that)`);
        continue;
      }
      if (!adapter?.capabilities.memberNames || !adapter.findPeople) {
        unresolved.push(`"${shown}" (names can't be looked up)`);
        continue;
      }
      const found = await adapter
        .findPeople(
          name,
          scope.map((g) => g.chatId),
        )
        .catch(() => []);
      const [only] = found;
      if (found.length === 1 && only) {
        add({ id: only.id, name: clean(only.name, NAME_MAX) });
        continue;
      }
      if (found.length === 0) {
        unresolved.push(`"${shown}" (nobody by that name in FUSHI's groups)`);
        continue;
      }
      const inGroups = [...new Set(found.flatMap((p) => p.chatIds))].map((id) => byId.get(id) ?? "a group");
      unresolved.push(
        `"${shown}" (${found.length} people by that name${
          where === undefined && inGroups.length > 1
            ? `: type it as ${inGroups
                .slice(0, 3)
                .map((g) => `"${clean(name, NAME_MAX)} (${clean(g, 60)})"`)
                .join(" or ")}`
            : ": pick them in the people picker"
        })`,
      );
    }
    if (typed.length > AUDIENCE_NAMES_MAX)
      unresolved.push(
        `${typed.length - AUDIENCE_NAMES_MAX} more names (at most ${AUDIENCE_NAMES_MAX} at once)`,
      );
    return {
      audience: { groups, people },
      groupNames: groups.map((g) => byId.get(g) ?? g),
      unresolved,
    };
  }

  /** Edits the card to its outcome, with no form or buttons and a token dead on issue. */
  async #resolve(c: StickerCard, resolved: string): Promise<void> {
    const out = this.#o.out;
    const note = stickerNote(this.#o.db, c.stickerId);
    if (!out || !note || c.chatId === undefined || c.messageId === undefined) return;
    await resolveOwnerCard({
      db: this.#o.db,
      out,
      purpose: "sticker",
      refId: c.cardId,
      chatId: c.chatId,
      messageId: c.messageId,
      now: this.#now(),
      render: (token) => card(note, c.reason, { lines: [], prefill: {} }, token, this.#o.ownerId(), []),
      resolved,
      dmWith: this.#o.ownerId(),
      log: (why) => this.#log(`card ${c.messageId} not resolved: ${why}`),
    });
  }

  #audit(
    kind: string,
    decision: string,
    refs: Record<string, unknown>,
    reason?: string,
    actor = "fushid",
  ): void {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason === undefined ? {} : { reason }) });
  }

  #log(message: string): void {
    this.#o.log?.(`stickers: ${message}`);
  }
}

/** A name as typed names are matched: case, spacing and the separators `,` `;` aside. */
function nameKey(name: string): string {
  return name
    .replace(/[,;\s]+/g, " ")
    .trim()
    .toLowerCase();
}

/** The audience part of a Save's outcome line: what is allowed now, and what was left out. */
function audienceLine(a: { audience: StickerAudience; groupNames: string[]; unresolved: string[] }): string {
  const parts: string[] = [];
  if (a.groupNames.length > 0) parts.push(`in ${a.groupNames.map((g) => clean(g, 60)).join(", ")}`);
  if (a.audience.people.length > 0)
    parts.push(`to ${a.audience.people.map((p) => clean(p.name ?? "a person picked", NAME_MAX)).join(", ")}`);
  let line = parts.length > 0 ? ` · also OK ${parts.join("; ")}` : "";
  if (a.unresolved.length > 0)
    line += ` · not added: ${a.unresolved.join("; ")}. Reply \`/fushi sticker\` to the sticker to fix it`;
  return line;
}

/** One line, no brackets or angle brackets (nothing in it can close a placeholder or a data block). */
function clean(text: string, max: number): string {
  const t = text
    .replace(/[[\]<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** A card asks who the person is when the sticker shows one, or the owner opened it themselves. */
function askPerson(note: StickerNote, reason: StickerCard["reason"]): boolean {
  return showsPerson(note) || (reason === "owner_asked" && note.showsPerson === true);
}

function buttonsFor(note: StickerNote, reason: StickerCard["reason"]): CardButton[] {
  const b: CardButton[] = [{ label: "Save", choice: "save", style: "primary" }];
  if (askPerson(note, reason)) b.push({ label: "Not a real person", choice: "not_person" });
  b.push({ label: "Skip", choice: "skip" });
  return b;
}

function card(
  note: StickerNote,
  reason: StickerCard["reason"],
  s: { lines: string[]; prefill: { name?: string; person?: string } },
  token: CardToken,
  ownerId: string,
  groups: Array<{ chatId: string; name: string }>,
): Extract<OutboundMessage, { form: "sticker_card" }> {
  const ask = askPerson(note, reason);
  const prefill: { name?: string; person?: string; explanation?: string } = {};
  if (ask) {
    const name = note.personName ?? s.prefill.name;
    const person = note.personId ?? s.prefill.person;
    if (name) prefill.name = name;
    if (person) prefill.person = person;
  }
  if (note.explanation) prefill.explanation = note.explanation;
  const candidates = ask
    ? [...new Set([prefill.person, ownerId].filter((x): x is string => x !== undefined))]
    : [];
  const allowed = note.audience ?? { groups: [], people: [] };
  return {
    form: "sticker_card",
    title: reason === "real_person" ? "A sticker shows a real person" : "A note on this sticker",
    description: note.description ?? "Not described yet.",
    ...(note.caption ? { caption: note.caption } : {}),
    suggestions: s.lines,
    askPerson: ask,
    prefill,
    candidates,
    ...(ask
      ? {
          audience: {
            groups,
            people: [...new Set([...candidates, ...allowed.people.map((p) => p.id)])],
            allowed: { groups: [...allowed.groups], people: allowed.people.map((p) => ({ ...p })) },
          },
        }
      : {}),
    token,
    buttons: buttonsFor(note, reason),
  };
}
