// `sticker_update` (owner sessions; owner's request 2026-11-14): the owner tells their session what to
// change on a sticker, instead of opening its card. The session names the sticker by the ref it already
// sees (`[sticker: … · ref=…]`, in the message it answers, a quote or `chat_history`); only a sticker seen
// in the session's own chat is accepted. Fields: the description (the owner's line, or one fresh line from
// the describing model with `redescribe`), the owner's note, whether it shows a real person, who it shows
// (an @mention of the owner's message, or a name the people notes' way: ambiguous or unknown comes back to
// the session to ask), and where else it may go (added to "Also OK to send in / to", resolved the card's
// way). Person and audience take the card's rule: only on a sticker that shows a real person. The send
// rule (./rule.ts) then reads the new label.
//
// Run only on the owner's own message in the owner's DM (persona memory's `OwnerTurn`), and in a session
// that read outside content only when that message asks about a sticker. Every change is a
// `sticker_writes` row with the before and after and their diff (memory's diff format), plus an audit row;
// `undo` reverts a change (`s<N>`, or the last one) from its recorded before, refused when the sticker
// changed since.
import type { AuditLog } from "../audit/index.ts";
import type { PeopleAccess } from "../people/index.ts";
import {
  type Db,
  lastUndoableStickerWrite,
  latestStickerSighting,
  recordStickerWrite,
  type StickerAudience,
  type StickerEdit,
  type StickerNote,
  type StickerWrite,
  setStickerEdit,
  stickerEditOf,
  stickerNote,
  stickerWrite,
  stickerWriteUndoneBy,
} from "../registry/index.ts";
import { diff, type OwnerTurn, ownerAsked } from "../sessions/memory.ts";
import { DESCRIPTION_MAX } from "./describe.ts";
import {
  AUDIENCE_FIELDS,
  AUDIENCE_NAMES_MAX,
  EXPLANATION_MAX,
  NAME_MAX,
  type StickerLibrary,
} from "./library.ts";

export interface StickerUpdateInput {
  ref: string;
  /** Replaces the description line. */
  description?: string;
  /** The owner's explanation ("" clears it). */
  note?: string;
  real_person?: boolean;
  /** Who it shows: an `@name` the owner's message mentions, or a name. */
  person?: string;
  /** Added to "Also OK to send in / to": groups FUSHI is in (by name) and people (`@name`, a name, `Name (group)`). */
  audience?: string[];
  /** One fresh description from the describing model. */
  redescribe?: boolean;
}

export type StickerUpdateResult =
  | { ok: true; changeId: string; lines: string[]; diff: string }
  | { ok: false; reason: string; candidates?: string[] };

export type StickerUndoResult =
  | { ok: true; changeId: string; undid: string; diff: string }
  | { ok: false; reason: string };

export interface StickerUpdatesOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  library: Pick<StickerLibrary, "redescribe" | "audienceOf" | "offeredGroups">;
  /** The people notes' resolution of a person (`findPerson`); without it only @mentions resolve. */
  people?: Pick<PeopleAccess, "findPerson">;
  now?: () => Date;
}

/** What an owner's message asking about a sticker says (English or Chinese). */
const STICKER_ASK = /sticker|表情|贴纸|贴图/i;

/** A change id as sessions see it: `s<N>`. */
export const stickerChangeId = (writeId: number) => `s${writeId}`;
/** What `undo`'s `change` names a sticker change by: `s<N>`, or `sticker` for the last one. */
export const STICKER_CHANGE = /^(s\d+|sticker)$/i;

/**
 * Whether this turn may change a sticker: the owner's own message in the owner's DM started it and, in a
 * session that read outside content, that message asks about a sticker. A reason to refuse, or nothing.
 */
export function stickerUpdateAllowed(turn: OwnerTurn): string | undefined {
  if (!turn.ownerInDm)
    return "stickers change only on the owner's own instruction in the owner's DM, in this turn";
  if (turn.outside && !STICKER_ASK.test(turn.text))
    return "this session has read outside content: a sticker changes only when the owner's own message asks about a sticker";
  return undefined;
}

export class StickerUpdates {
  readonly #o: StickerUpdatesOptions;
  readonly #now: () => Date;

  constructor(o: StickerUpdatesOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  async update(input: StickerUpdateInput, turn: OwnerTurn): Promise<StickerUpdateResult> {
    const refused = stickerUpdateAllowed(turn);
    if (refused) return { ok: false, reason: refused };
    const ref = input.ref.trim();
    const note = ref === "" ? undefined : stickerNote(this.#o.db, ref);
    if (!note || !latestStickerSighting(this.#o.db, ref, turn.chatId))
      return {
        ok: false,
        reason:
          "that sticker hasn't appeared in this chat: use the ref of a sticker you can see here (the message you are answering, a quote, or `chat_history`)",
      };
    const audienceIn = (input.audience ?? [])
      .map((a) => a.replace(/\s+/g, " ").trim())
      .filter((a) => a !== "");
    if (
      input.description === undefined &&
      input.note === undefined &&
      input.real_person === undefined &&
      input.person === undefined &&
      audienceIn.length === 0 &&
      input.redescribe !== true
    )
      return {
        ok: false,
        reason: "nothing to change: give description, note, real_person, person, audience or redescribe",
      };
    if (input.description !== undefined && input.redescribe === true)
      return { ok: false, reason: "give description or redescribe, not both" };
    if (input.real_person === false && (input.person !== undefined || audienceIn.length > 0))
      return {
        ok: false,
        reason:
          "real_person false clears who it shows and where else it may go: don't give person or audience with it",
      };
    if (audienceIn.length > AUDIENCE_NAMES_MAX)
      return { ok: false, reason: `at most ${AUDIENCE_NAMES_MAX} audience entries at once` };

    const before = stickerEditOf(note);
    const after: StickerEdit = stickerEditOf(note);
    const lines: string[] = [];

    if (input.description !== undefined) {
      const d = oneLine(input.description);
      if (d === "") return { ok: false, reason: "description: give the new line (or use redescribe)" };
      if (d.length > DESCRIPTION_MAX)
        return { ok: false, reason: `description is longer than ${DESCRIPTION_MAX} characters` };
      after.description = d;
      lines.push(`description: ${d}`);
    }
    if (input.note !== undefined) {
      const n = oneLine(input.note);
      if (n.length > EXPLANATION_MAX)
        return { ok: false, reason: `note is longer than ${EXPLANATION_MAX} characters` };
      if (n === "") delete after.explanation;
      else after.explanation = n;
      lines.push(n === "" ? "note cleared" : `note: ${n}`);
    }
    if (input.real_person === true) {
      after.showsPerson = true;
      if (after.personState === "not_person") after.personState = "unlabelled";
      lines.push("shows a real person");
    } else if (input.real_person === false) {
      // The card's "Not a real person": who it shows and where else it may go are cleared.
      after.personState = "not_person";
      delete after.personId;
      delete after.personName;
      delete after.audience;
      lines.push("not a real person");
    }
    // The card asks who it shows, and where else it may go, only for a sticker that shows a real person.
    const person = after.showsPerson === true && after.personState !== "not_person";
    if ((input.person !== undefined || audienceIn.length > 0) && !person)
      return {
        ok: false,
        reason:
          "it isn't marked as showing a real person: who it shows and where else it may go are set only on one that does (give real_person true too if the owner says it does)",
      };
    if (input.person !== undefined) {
      const who = input.person.trim();
      if (who === "") return { ok: false, reason: "person: who it shows (an @mention or their name)" };
      const found = await this.#person(who, turn);
      if (!found.ok) return found;
      after.personState = "labelled";
      after.personId = found.id;
      after.personName = found.name.slice(0, NAME_MAX);
      lines.push(`shows ${after.personName}`);
    }
    if (audienceIn.length > 0) {
      const r = await this.#audience(note, audienceIn, turn);
      if (!r.ok) return r;
      const groups = [...new Set([...(after.audience?.groups ?? []), ...r.audience.groups])];
      const people = [...(after.audience?.people ?? [])];
      for (const p of r.audience.people) if (!people.some((x) => x.id === p.id)) people.push(p);
      after.audience = { groups, people };
      lines.push(`also OK ${r.shown.join(", ")}`);
    }
    if (input.redescribe === true) {
      const d = await this.#o.library.redescribe(ref, turn.chatId);
      if (!d.ok) return { ok: false, reason: `no fresh description: ${d.reason}` };
      after.description = d.description;
      after.caption = d.caption;
      // A fresh look may find a real person; it never clears one (that is the owner's real_person false).
      if (d.realPerson && after.showsPerson !== true) after.showsPerson = true;
      lines.push(`description (described again): ${d.description}`);
    }

    const next = stickerEditOf(after);
    if (JSON.stringify(next) === JSON.stringify(before))
      return { ok: false, reason: "nothing changed: the sticker already says that" };
    const w = this.#write(ref, before, next, turn.sessionId);
    this.#o.audit.write({
      actor: turn.sessionId,
      kind: "sticker.write",
      decision: "updated",
      // Which fields, never their text (the library audits flags and counts only).
      refs: {
        stickerId: ref,
        writeId: w.writeId,
        sessionId: turn.sessionId,
        fields: fieldsOf(input, audienceIn),
        ...(next.personId ? { personId: next.personId } : {}),
      },
      at: w.at,
    });
    return { ok: true, changeId: stickerChangeId(w.writeId), lines, diff: w.diff };
  }

  /**
   * Reverts one sticker change from its recorded before: `change` names it (`s12`), else (or `sticker`) the
   * last one neither undone nor an undo. Refused when the sticker changed since (undo the later one first).
   */
  undo(change: string | undefined, turn: OwnerTurn): StickerUndoResult {
    const refused = ownerAsked("undo", turn);
    if (refused) return { ok: false, reason: refused };
    const named = change?.trim().toLowerCase();
    let target: StickerWrite | undefined;
    if (named && named !== "sticker") {
      const m = /^s(\d+)$/.exec(named);
      target = m ? stickerWrite(this.#o.db, Number(m[1])) : undefined;
      if (!target) return { ok: false, reason: `no sticker change ${change}` };
      if (target.undoes !== undefined)
        return { ok: false, reason: `${named} is itself an undo: undo is one way` };
      const by = stickerWriteUndoneBy(this.#o.db, target.writeId);
      if (by !== undefined)
        return { ok: false, reason: `${named} was already undone by ${stickerChangeId(by)}` };
    } else {
      target = lastUndoableStickerWrite(this.#o.db);
      if (!target) return { ok: false, reason: "no sticker change to undo" };
    }
    const id = stickerChangeId(target.writeId);
    const note = stickerNote(this.#o.db, target.stickerId);
    if (!note || JSON.stringify(stickerEditOf(note)) !== target.after)
      return { ok: false, reason: `that sticker changed since ${id}: undo the later change first` };
    const before = stickerEditOf(note);
    const back = stickerEditOf(JSON.parse(target.before) as StickerEdit);
    const w = this.#write(target.stickerId, before, back, turn.sessionId, target.writeId);
    this.#o.audit.write({
      actor: turn.sessionId,
      kind: "sticker.write",
      decision: "undone",
      refs: {
        stickerId: target.stickerId,
        writeId: w.writeId,
        undoes: target.writeId,
        sessionId: turn.sessionId,
      },
      at: w.at,
    });
    return { ok: true, changeId: stickerChangeId(w.writeId), undid: id, diff: w.diff };
  }

  #write(
    ref: string,
    before: StickerEdit,
    after: StickerEdit,
    sessionId: string,
    undoes?: number,
  ): { writeId: number; diff: string; at: Date } {
    const at = this.#now();
    const header = [
      `# sticker: ${ref}`,
      ...(undoes === undefined ? [] : [`# undoes: ${stickerChangeId(undoes)}`]),
    ];
    const d = diff(editText(before), editText(after), header);
    setStickerEdit(this.#o.db, ref, after, sessionId, at);
    const writeId = recordStickerWrite(this.#o.db, {
      at,
      stickerId: ref,
      before,
      after,
      diff: d,
      actor: sessionId,
      sessionId,
      ...(undoes === undefined ? {} : { undoes }),
    });
    return { writeId, diff: d, at };
  }

  /** Who the sticker shows: an `@name` of the owner's message, else the people notes' way. */
  async #person(
    who: string,
    turn: OwnerTurn,
  ): Promise<{ ok: true; id: string; name: string } | { ok: false; reason: string; candidates?: string[] }> {
    if (this.#o.people) {
      const r = await this.#o.people.findPerson(who, turn.mentions);
      return r.ok ? r : { ...r, reason: `who it shows: ${r.reason}` };
    }
    const key = who.replace(/^@/, "").trim().toLowerCase();
    const hits = (turn.mentions ?? []).filter((m) => m.name.trim().toLowerCase() === key);
    const [only] = hits;
    if (who.startsWith("@") && hits.length === 1 && only) return { ok: true, id: only.id, name: only.name };
    return {
      ok: false,
      reason: "who it shows: people can't be looked up by name now: ask the owner to @mention them",
    };
  }

  /**
   * "Also OK to send in / to", the card's way: a group FUSHI's card offers, by its name; a person the
   * owner's message @mentions; any other entry a name looked up in the offered groups' member lists
   * (`Name (group)` in that group only). Anything left unresolved: nothing changes, the session asks.
   */
  async #audience(
    note: StickerNote,
    entries: readonly string[],
    turn: OwnerTurn,
  ): Promise<{ ok: true; audience: StickerAudience; shown: string[] } | { ok: false; reason: string }> {
    const offered = await this.#o.library.offeredGroups();
    const groups: string[] = [];
    const mentioned: Array<{ id: string; name: string }> = [];
    const names: string[] = [];
    const unresolved: string[] = [];
    for (const entry of entries) {
      const key = nameKey(entry);
      const group = offered.find((g) => nameKey(g.name) === key || g.chatId === entry);
      if (group) {
        groups.push(group.chatId);
        continue;
      }
      if (entry.startsWith("@")) {
        const hits = new Map(
          (turn.mentions ?? [])
            .filter((m) => nameKey(m.name) === nameKey(entry.slice(1)))
            .map((m) => [m.id, m.name]),
        );
        if (hits.size === 1) {
          const [id, name] = [...hits][0] as [string, string];
          mentioned.push({ id, name });
          continue;
        }
        if (hits.size > 1) {
          unresolved.push(`"${entry}" (the owner's message @mentions several people shown that way)`);
          continue;
        }
      }
      names.push(entry.replace(/^@/, ""));
    }
    const r = await this.#o.library.audienceOf(note, {
      people: {},
      text: { [AUDIENCE_FIELDS.names]: names.join("\n") },
      lists: { [AUDIENCE_FIELDS.groups]: groups, [AUDIENCE_FIELDS.people]: [] },
    });
    unresolved.push(...r.unresolved);
    if (unresolved.length > 0)
      return {
        ok: false,
        reason: `nothing changed: ask the owner who or which group they mean (an @mention names exactly one person; \`Name (group)\` looks in one group): ${unresolved.join("; ")}`,
      };
    const people = [...r.audience.people];
    for (const m of mentioned)
      if (!people.some((p) => p.id === m.id)) people.push({ id: m.id, name: m.name.slice(0, NAME_MAX) });
    const shown = [...r.groupNames.map((g) => `in ${g}`), ...people.map((p) => `to ${p.name ?? "a person"}`)];
    return { ok: true, audience: { groups: r.audience.groups, people }, shown };
  }
}

/** The fields a change touched, for the audit row. */
function fieldsOf(input: StickerUpdateInput, audience: readonly string[]): string[] {
  const f: string[] = [];
  if (input.description !== undefined) f.push("description");
  if (input.note !== undefined) f.push("note");
  if (input.real_person !== undefined) f.push("real_person");
  if (input.person !== undefined) f.push("person");
  if (audience.length > 0) f.push("audience");
  if (input.redescribe === true) f.push("redescribe");
  return f;
}

/** A sticker's editable fields as diffable text, one `field: value` line each. */
export function editText(e: StickerEdit): string {
  const lines: string[] = [];
  if (e.description !== undefined) lines.push(`description: ${e.description}`);
  if (e.caption) lines.push(`caption: ${e.caption}`);
  lines.push(`real person: ${e.personState === "not_person" ? "no" : e.showsPerson ? "yes" : "no"}`);
  lines.push(`label: ${e.personState}`);
  if (e.personId !== undefined || e.personName !== undefined)
    lines.push(`person: ${e.personName ?? "(no name)"}${e.personId ? ` (${e.personId})` : ""}`);
  if (e.audience?.groups.length) lines.push(`also OK in: ${e.audience.groups.join(", ")}`);
  if (e.audience?.people.length)
    lines.push(
      `also OK to: ${e.audience.people.map((p) => `${p.name ?? "(no name)"} (${p.id})`).join(", ")}`,
    );
  if (e.explanation !== undefined) lines.push(`note: ${e.explanation}`);
  return `${lines.join("\n")}\n`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function nameKey(name: string): string {
  return name
    .replace(/[,;\s]+/g, " ")
    .trim()
    .toLowerCase();
}
