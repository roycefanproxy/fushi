// Privileged-read marks (T14, walkthrough knowledge.md §2.6, Q7): which owner-only and restricted docs a
// session has read, kept in the registry so compaction and restarts keep them. Once a session read an
// owner-only doc, every `post_to_group` from it needs the owner's approval of the exact text; after a
// restricted doc, a post to a chat outside that doc's audience does. Marks travel with what a marked session
// writes (`carry`): a session that reads it is marked too (`readCarried`). A session started for the same
// episode inherits the earlier sessions' marks (`inheritEpisode`).
import type { Db } from "../registry/index.ts";
import { isProfile, profileDef } from "../sessions/profile-registry.ts";
import type { Doc } from "./doc.ts";

export interface Mark {
  docId: string;
  class: "restricted" | "owner-only";
  audience: readonly string[];
  via: string;
  at: string;
}

type Row = { doc_id: string; class: Mark["class"]; audience: string; via: string; at: string };

const toMark = (r: Row): Mark => ({
  docId: r.doc_id,
  class: r.class,
  audience: JSON.parse(r.audience) as string[],
  via: r.via,
  at: r.at,
});

/** Why a post from a session with `marks` into the chat with `handle` needs the owner's tap, or undefined. */
export function postApprovalReason(marks: readonly Mark[], handle: string | undefined): string | undefined {
  const owner = marks.find((m) => m.class === "owner-only");
  if (owner) return `read owner-only knowledge: ${owner.docId}`;
  const out = marks.find((m) => m.class === "restricted" && (!handle || !m.audience.includes(handle)));
  if (out) return `read restricted knowledge for ${out.audience.join(", ")}: ${out.docId}`;
  return undefined;
}

/** Whether a reader in a chat (group sessions) may see something carrying these marks. */
export function marksVisibleTo(
  marks: readonly Mark[],
  viewer: { profile: string; handle?: string; outsideMembers: boolean },
): boolean {
  // The profile's reach (./profile-registry.ts `knowledge`); one the registry doesn't know reads none.
  const reach = isProfile(viewer.profile) ? profileDef(viewer.profile).knowledge : "none";
  switch (reach) {
    case "all":
      return true;
    case "audience":
      break;
    case "none":
      return marks.length === 0;
    default: {
      const _unknown: never = reach;
      return marks.length === 0;
    }
  }
  return marks.every(
    (m) =>
      m.class === "restricted" &&
      !viewer.outsideMembers &&
      viewer.handle !== undefined &&
      m.audience.includes(viewer.handle),
  );
}

export class KnowledgeMarks {
  readonly #db: Db;
  readonly #now: () => Date;

  constructor(db: Db, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
  }

  /** Marks `sessionId` with the privileged docs among `docs`; returns the ones that were new. */
  record(sessionId: string, docs: readonly Pick<Doc, "id" | "class" | "audience">[], via: string): Mark[] {
    const at = this.#now().toISOString();
    const ins = this.#db.prepare(
      "INSERT OR IGNORE INTO knowledge_reads (session_id, doc_id, class, audience, via, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const added: Mark[] = [];
    for (const d of docs) {
      if (d.class === "group-safe") continue;
      const r = ins.run(sessionId, d.id, d.class, JSON.stringify(d.audience), via, at);
      if (Number(r.changes) > 0)
        added.push({ docId: d.id, class: d.class, audience: [...d.audience], via, at });
    }
    return added;
  }

  of(sessionId: string): Mark[] {
    return (
      this.#db
        .prepare(
          "SELECT doc_id, class, audience, via, at FROM knowledge_reads WHERE session_id = ? ORDER BY at, doc_id",
        )
        .all(sessionId) as Row[]
    ).map(toMark);
  }

  /** A new session of an episode inherits the marks of the episode's earlier sessions. */
  inheritEpisode(sessionId: string, episodeId: string): Mark[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT r.doc_id, r.class, r.audience, r.via, r.at FROM knowledge_reads r
         JOIN sessions s ON s.session_id = r.session_id
         WHERE s.episode_id = ? AND r.session_id <> ?`,
      )
      .all(episodeId, sessionId) as Row[];
    return this.#copy(sessionId, rows.map(toMark), "inherited");
  }

  /** Puts the marks of `sessionId` on what it wrote (`fact:persona/<id>`, `person:<id>`, `topic_entry:<id>`, `job:<id>`). */
  carry(sessionId: string, target: string): number {
    const marks = this.of(sessionId);
    const at = this.#now().toISOString();
    const ins = this.#db.prepare(
      "INSERT OR IGNORE INTO knowledge_carried (target, doc_id, class, audience, session_id, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let n = 0;
    for (const m of marks)
      n += Number(ins.run(target, m.docId, m.class, JSON.stringify(m.audience), sessionId, at).changes);
    return n;
  }

  /** The marks something carries. */
  carried(target: string): Mark[] {
    return (
      this.#db
        .prepare(
          "SELECT doc_id, class, audience, 'carried:' || target AS via, at FROM knowledge_carried WHERE target = ? ORDER BY at, doc_id",
        )
        .all(target) as Row[]
    ).map(toMark);
  }

  /** A session read something a marked session wrote: it gets those marks. */
  readCarried(sessionId: string, target: string): Mark[] {
    return this.#copy(sessionId, this.carried(target), `carried:${target}`);
  }

  #copy(sessionId: string, marks: readonly Mark[], via: string): Mark[] {
    return this.record(
      sessionId,
      marks.map((m) => ({ id: m.docId, class: m.class, audience: m.audience })),
      via,
    );
  }
}
