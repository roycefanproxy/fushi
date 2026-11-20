// The owner's people notes (T18): `personas/<persona>/people.yaml` (0600), one record per person by
// internal ID: `name` (cached from the member lists or the directory, refreshed), `role`, `team` and free
// `notes`. Written only from the verified owner: the owner's `/fushi person …` commands, and an owner
// session's `remember` with a `person` target on a turn the owner's own DM message started (persona memory's
// `OwnerTurn`; in a session that read outside content, only when that message names the person). Every
// write is a `people_writes` row with its diff (memory's diff format) and an audit row; `undo` reverts the
// last change from its recorded before, refused when the record changed since.
//
// Who sees what (enforced here, not by the model): owner sessions everything (`person_info`); group
// sessions only `name`, `role` and `team` of people who are members of that group (`who_is`), never
// `notes`; coding sessions nothing.
import { z } from "zod";
import type { Membership, PersonMatch } from "../adapter/contract.ts";
import type { AuditLog } from "../audit/index.ts";
import { ConfigWriteRefused, editYamlFile } from "../config/write.ts";
import { type Db, lastUndoablePeopleWrite, type PeopleWrite, recordPeopleWrite } from "../registry/index.ts";
import { diff, type OwnerTurn } from "../sessions/memory.ts";

/**
 * Who writes a person's record: the owner (`actor` their ID), or a session (`sessionId`) with its mark at
 * the write (`mark`, safeguards §4: its first source, or "" when clean), kept with the write.
 */
export interface PeopleWriter {
  actor: string;
  sessionId?: string;
  mark?: string;
}

export const PERSON_FIELDS = ["role", "team", "notes"] as const;
export type PersonField = (typeof PERSON_FIELDS)[number];

/** What a group session may see of a person: never `notes`. */
export const GROUP_VISIBLE_FIELDS = ["name", "role", "team"] as const;

const FIELD_MAX: Record<PersonField | "name", number> = { name: 120, role: 200, team: 200, notes: 2000 };

const Person = z
  .object({
    name: z.string().max(FIELD_MAX.name).optional(),
    role: z.string().max(FIELD_MAX.role).optional(),
    team: z.string().max(FIELD_MAX.team).optional(),
    notes: z.string().max(FIELD_MAX.notes).optional(),
  })
  .strict();
export type PersonRecord = z.infer<typeof Person>;

const PeopleFile = z
  .object({ people: z.record(z.string().regex(/^[a-z]+:\S+$/, "an internal person ID"), Person).default({}) })
  .strict();
type PeopleFile = z.infer<typeof PeopleFile>;

export interface PeopleNotesOptions {
  /** `personas/<persona>/people.yaml`. */
  file: string;
  db: Db;
  audit: Pick<AuditLog, "write">;
  now?: () => Date;
}

export type PersonWriteResult =
  | {
      ok: true;
      changed: boolean;
      before: PersonRecord | undefined;
      after: PersonRecord | undefined;
      writeId?: number;
    }
  | { ok: false; reason: string };

const clean = (r: PersonRecord): PersonRecord | undefined => {
  const out: PersonRecord = {};
  for (const k of ["name", "role", "team", "notes"] as const) {
    const v = r[k]?.trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/** A record as diffable text, one `field: value` line each. */
function recordText(r: PersonRecord | undefined): string {
  if (!r) return "";
  return (["name", "role", "team", "notes"] as const)
    .filter((k) => r[k] !== undefined)
    .map((k) => `${k}: ${(r[k] ?? "").replace(/\n/g, "\n  ")}\n`)
    .join("");
}

export class PeopleNotes {
  readonly #o: PeopleNotesOptions;
  readonly #now: () => Date;

  constructor(o: PeopleNotesOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /** Every record, by internal person ID (an unreadable file reads as empty). */
  all(): Map<string, PersonRecord> {
    try {
      const r = editYamlFile(this.#o.file, PeopleFile, () => false);
      return new Map(Object.entries(r.after.people));
    } catch {
      return new Map();
    }
  }

  get(personId: string): PersonRecord | undefined {
    return this.all().get(personId);
  }

  /** People whose recorded name is `name` (ignoring case and spacing). */
  byName(name: string): Array<{ id: string; record: PersonRecord }> {
    const key = norm(name);
    return [...this.all()]
      .filter(([, r]) => r.name !== undefined && norm(r.name) === key)
      .map(([id, record]) => ({ id, record }));
  }

  /**
   * Sets (or, with `value` undefined, clears) one field of a person's record, from the owner (`actor`
   * the owner's ID, or a session ID with `sessionId`). `name` caches their display name.
   */
  set(
    personId: string,
    field: PersonField | "name",
    value: string | undefined,
    by: PeopleWriter,
  ): PersonWriteResult {
    const v = value?.trim();
    if (v !== undefined && v.length > FIELD_MAX[field])
      return { ok: false, reason: `${field} is longer than ${FIELD_MAX[field]} characters` };
    return this.#write(personId, (cur) => clean({ ...cur, [field]: v === "" ? undefined : v }), by);
  }

  /** Refreshes the cached display name (no-op when unchanged or unknown). */
  refreshName(personId: string, name: string | undefined, actor = "fushid"): void {
    if (!name) return;
    const cur = this.get(personId);
    if (!cur || cur.name === name) return;
    this.set(personId, "name", name, { actor });
  }

  /** Reverts the last change not undone yet from its recorded before; refused when changed since. */
  undo(
    actor: string,
  ): { ok: true; write: PeopleWrite; after: PersonRecord | undefined } | { ok: false; reason: string } {
    const last = lastUndoablePeopleWrite(this.#o.db);
    if (!last) return { ok: false, reason: "nothing to undo" };
    // Refused when the record isn't what that change left (changed since, by hand or by a later write).
    if (JSON.stringify(this.get(last.personId) ?? null) !== JSON.stringify(last.after ?? null))
      return { ok: false, reason: "that person's record changed since: undo the later change first" };
    const r = this.#write(last.personId, () => last.before, { actor }, last.writeId);
    if (!r.ok) return r;
    return { ok: true, write: last, after: r.after };
  }

  #write(
    personId: string,
    next: (cur: PersonRecord | undefined) => PersonRecord | undefined,
    by: PeopleWriter,
    undoes?: number,
  ): PersonWriteResult {
    if (!/^[a-z]+:\S+$/.test(personId)) return { ok: false, reason: "not a person ID" };
    let before: PersonRecord | undefined;
    let after: PersonRecord | undefined;
    try {
      const r = editYamlFile(this.#o.file, PeopleFile, (doc, current: PeopleFile | undefined) => {
        if (!current) throw new ConfigWriteRefused("people.yaml is invalid now: fix it first");
        before = current.people[personId];
        after = next(before);
        if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return false;
        if (after === undefined) doc.deleteIn(["people", personId]);
        else doc.setIn(["people", personId], doc.createNode(after));
        return true;
      });
      if (!r.changed) return { ok: true, changed: false, before, after };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    const at = this.#now();
    const d = diff(recordText(before), recordText(after), [`# person: ${personId}`]);
    const writeId = recordPeopleWrite(this.#o.db, {
      at,
      personId,
      before,
      after,
      diff: d,
      actor: by.actor,
      ...(by.sessionId ? { sessionId: by.sessionId } : {}),
      ...(undoes === undefined ? {} : { undoes }),
      ...(by.mark !== undefined ? { authorMark: by.mark } : {}),
    });
    this.#o.audit.write({
      actor: by.actor,
      kind: "people.write",
      decision:
        undoes === undefined
          ? after === undefined
            ? "cleared"
            : before === undefined
              ? "created"
              : "updated"
          : "undone",
      refs: {
        personId,
        writeId,
        ...(undoes === undefined ? {} : { undoes }),
        ...(by.sessionId ? { sessionId: by.sessionId } : {}),
      },
      at,
    });
    return { ok: true, changed: true, before, after, writeId };
  }
}

export function norm(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

/** One person as the owner (and owner sessions) see them. */
export function ownerView(id: string, r: PersonRecord): string {
  const lines = [`${r.name ?? id}`];
  if (r.role) lines.push(`role: ${r.role}`);
  if (r.team) lines.push(`team: ${r.team}`);
  if (r.notes) lines.push(`notes: ${r.notes}`);
  return lines.join("\n");
}

/**
 * Whether an owner session's turn may write a person's record: the owner's own message in the owner's DM
 * started it, and (in a session that read outside content) that message names the person.
 */
export function personWriteAllowed(turn: OwnerTurn, names: readonly string[]): string | undefined {
  if (!turn.ownerInDm)
    return "people notes change only on the owner's own instruction in the owner's DM, in this turn";
  if (turn.outside) {
    const t = norm(turn.text);
    if (!names.some((n) => n.trim().length >= 2 && t.includes(norm(n))))
      return "this session has read outside content: a person's record changes only when the owner's own message names them";
  }
  return undefined;
}

/** What a session's people tools need of the chat adapter: member lists and names. */
export interface PeopleAdapter {
  membership(chatId: string, options?: { maxAgeMs?: number }): Promise<Membership>;
  findPeople?(name: string, chatIds: readonly string[]): Promise<PersonMatch[]>;
  personName?(personId: string, options?: { chatId?: string }): Promise<string | undefined>;
}

export interface PeopleAccessOptions {
  notes: PeopleNotes;
  adapter: () => PeopleAdapter | undefined;
  /** The allowlisted groups (where names are looked up for the owner). */
  groups: () => readonly string[];
}

export type RememberPersonResult =
  | { ok: true; text: string /** Whose record changed (internal ID). */; personId?: string }
  | { ok: false; reason: string; candidates?: string[] };

/**
 * The people notes as sessions reach them. Owner sessions: everything (`person_info`) and writes from
 * `remember` with a `person` target, on the owner's own instruction only. Group sessions: `who_is`, only
 * `name`, `role` and `team`, only for members of the session's own group; `notes` never. Coding sessions
 * get no tool at all (the profile lists none).
 */
export class PeopleAccess {
  readonly #o: PeopleAccessOptions;
  constructor(o: PeopleAccessOptions) {
    this.#o = o;
  }

  /** `person_info` (owner sessions): every record whose name holds `query` (all without one). */
  ownerInfo(query: string | undefined, onHits?: (personIds: string[]) => void): string {
    const q = norm(query ?? "");
    const hits = [...this.#o.notes.all()].filter(
      ([id, r]) => q === "" || norm(r.name ?? "").includes(q) || id === query,
    );
    if (hits.length === 0) return q === "" ? "no people notes yet" : `no people notes match "${query}"`;
    onHits?.(hits.slice(0, 30).map(([id]) => id));
    return hits
      .slice(0, 30)
      .map(([id, r]) => ownerView(id, r))
      .join("\n\n");
  }

  /**
   * `who_is` (group sessions): the members of `chatId` named `name` (the group's member list, then the
   * notes' names), each as `name · role · team`; never `notes`, never anyone outside the group.
   */
  async whoIs(name: string, chatId: string, hidden?: (personId: string) => boolean): Promise<string> {
    const adapter = this.#o.adapter();
    if (!adapter) return "the chat platform is not connected";
    let members: Set<string>;
    try {
      const m = await adapter.membership(chatId, { maxAgeMs: 60_000 });
      if (m.kind !== "group" || !m.memberIds) return "this group's members can't be listed";
      members = new Set(m.memberIds);
    } catch {
      return "this group's members can't be listed now";
    }
    const ids = new Set<string>();
    for (const p of (await adapter.findPeople?.(name, [chatId])) ?? []) ids.add(p.id);
    for (const r of this.#o.notes.byName(name)) ids.add(r.id);
    const inGroup = [...ids].filter((id) => members.has(id));
    if (inGroup.length === 0) return `no member of this group is named "${name}"`;
    const out: string[] = [];
    for (const id of inGroup.slice(0, 10)) {
      // T14 Q7: a note a marked session wrote stays out of a group that may not see what it read.
      const r = hidden?.(id) ? undefined : this.#o.notes.get(id);
      const shown = r?.name ?? (await adapter.personName?.(id, { chatId })) ?? name;
      const parts = [shown];
      if (r?.role) parts.push(`role: ${r.role}`);
      if (r?.team) parts.push(`team: ${r.team}`);
      if (!r?.role && !r?.team) parts.push("no role or team noted");
      out.push(parts.join(" · "));
    }
    return out.join("\n");
  }

  /**
   * One person by what the owner called them: an `@name` the owner's message @mentions is exactly that
   * person; otherwise the name among FUSHI's groups' member lists and the notes. Unknown or ambiguous: why,
   * with the candidates, for the session to ask the owner.
   */
  async findPerson(
    person: string,
    mentions?: ReadonlyArray<{ name: string; id: string }>,
  ): Promise<{ ok: true; id: string; name: string } | { ok: false; reason: string; candidates?: string[] }> {
    const raw = person.trim();
    if (raw.startsWith("@")) {
      const key = norm(raw.slice(1));
      const hits = new Map((mentions ?? []).filter((m) => norm(m.name) === key).map((m) => [m.id, m.name]));
      if (hits.size === 1) {
        const [id, name] = [...hits][0] as [string, string];
        return { ok: true, id, name: this.#o.notes.get(id)?.name ?? name };
      }
      if (hits.size > 1)
        return {
          ok: false,
          reason: `the owner's message @mentions several people shown as "${raw}": ask the owner which one`,
        };
    }
    const who = raw.replace(/^@/, "").trim();
    if (who === "") return { ok: false, reason: "a person's name is needed" };
    const found = new Map<string, string>();
    for (const r of this.#o.notes.byName(who)) found.set(r.id, r.record.name ?? who);
    const adapter = this.#o.adapter();
    const groups = [...this.#o.groups()];
    for (const p of (await adapter?.findPeople?.(who, groups).catch(() => [])) ?? []) found.set(p.id, p.name);
    if (found.size === 0)
      return {
        ok: false,
        reason: `no one named "${who}" in FUSHI's groups or the people notes: ask the owner for their full name as the chat shows it, or to @mention them`,
      };
    if (found.size > 1)
      return {
        ok: false,
        reason: `several people are named "${who}": ask the owner which one (an @mention names exactly one, or \`/fushi person\`)`,
        candidates: [...found.values()],
      };
    const [id, name] = [...found][0] as [string, string];
    return { ok: true, id, name };
  }

  /**
   * `remember` with a `person` target (owner sessions): resolves the name among FUSHI's groups and the
   * notes; ambiguous or unknown, nothing is written and the session asks the owner. Writes `role`, `team`,
   * and `text` appended to `notes`, only on the owner's own instruction (`personWriteAllowed`).
   */
  async rememberPerson(
    input: { person: string; role?: string; team?: string; text?: string },
    turn: OwnerTurn,
  ): Promise<RememberPersonResult> {
    const who = input.person.trim();
    if (who === "") return { ok: false, reason: "person: whose record (their name)" };
    if (!input.role?.trim() && !input.team?.trim() && !input.text?.trim())
      return { ok: false, reason: "give role, team or text (a note) for the person" };
    const refused = personWriteAllowed(turn, [who.replace(/^@/, "")]);
    if (refused) return { ok: false, reason: refused };
    const found = await this.findPerson(who, turn.mentions);
    if (!found.ok) return found;
    const { id, name } = found;
    const by: PeopleWriter = {
      actor: turn.sessionId,
      sessionId: turn.sessionId,
      ...(turn.mark !== undefined ? { mark: turn.mark } : {}),
    };
    const notes = this.#o.notes;
    if (!notes.get(id)?.name) notes.set(id, "name", name, by);
    const changed: string[] = [];
    for (const f of ["role", "team"] as const) {
      const v = input[f]?.trim();
      if (!v) continue;
      const r = notes.set(id, f, v, by);
      if (!r.ok) return { ok: false, reason: r.reason };
      changed.push(`${f}: ${v}`);
    }
    const text = input.text?.trim();
    if (text) {
      const cur = notes.get(id)?.notes;
      const next = cur ? (cur.includes(text) ? cur : `${cur}\n${text}`) : text;
      const r = notes.set(id, "notes", next, by);
      if (!r.ok) return { ok: false, reason: r.reason };
      changed.push(`notes: ${text}`);
    }
    return { ok: true, text: `noted on ${name} (people notes): ${changed.join("; ")}`, personId: id };
  }
}
