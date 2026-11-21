// The knowledge library (T14, walkthrough knowledge.md §2.3–2.5): every loaded pack's docs, held in memory
// from the start, and what a session may see of them. The filter is here, in fushid's code: an owner
// session sees every doc; a group session sees group-safe docs, and restricted docs whose audience names its
// chat's handle while the chat has no members from outside your organisation; a coding session sees none. A doc a session
// can't see reads exactly like one that doesn't exist. Search is plain keywords: title > headings and
// summary > body, case-insensitive, CJK by substring. Pure apart from the docs it holds.
import { profileDef, type SessionProfile } from "../sessions/profile-registry.ts";
import type { Doc } from "./doc.ts";

/** Who is reading. */
export interface Viewer {
  profile: SessionProfile;
  chatId: string;
  /** The chat's ACL handle, if it has one. */
  handle?: string;
  /** The chat allows, or now has, members from outside your organisation: no restricted docs there. */
  outsideMembers: boolean;
}

export interface PackIndex {
  pack: string;
  /** The pack's `knowledge/index.md`, as written. */
  lines: readonly string[];
  /** Index line number (0-based) → the doc id it links, for the lines that link one. */
  links: ReadonlyMap<number, string>;
}

export const SEARCH_LIMIT = { default: 5, max: 10 } as const;
export const READ_CAP = { lines: 400, bytes: 64 * 1024 } as const;
const QUERY_MAX = 200;
const MATCH_LINE_MAX = 200;
const DOC_ID = /^[a-z][a-z0-9-]{0,63}\/(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\p{L}\p{N}._/-]{1,200}$/u;

/** Whether a viewer may see a doc, by its profile's reach (./profile-registry.ts `knowledge`). */
export function visible(doc: Doc, v: Viewer): boolean {
  const reach = profileDef(v.profile).knowledge;
  switch (reach) {
    case "all":
      return true;
    case "none":
      return false;
    case "audience":
      break;
    default: {
      const _unknown: never = reach;
      return false;
    }
  }
  if (doc.class === "group-safe") return true;
  if (doc.class !== "restricted" || v.outsideMembers || !v.handle) return false;
  return doc.audience.includes(v.handle);
}

export type SearchResult = { ok: true; text: string; docs: Doc[] } | { ok: false; reason: string };
export type ReadResult = { ok: true; text: string; doc?: Doc } | { ok: false; reason: string };

export class Library {
  readonly #docs: Map<string, Doc>;
  readonly #indexes: readonly PackIndex[];

  constructor(docs: readonly Doc[] = [], indexes: readonly PackIndex[] = []) {
    this.#docs = new Map(docs.map((d) => [d.id, d]));
    this.#indexes = indexes;
  }

  get size(): number {
    return this.#docs.size;
  }

  all(): Doc[] {
    return [...this.#docs.values()];
  }

  get(id: string): Doc | undefined {
    return this.#docs.get(id);
  }

  /**
   * T17 (docs/m0/walkthroughs/evals.md Q4): the same library without the docs `keep` refuses; their index
   * lines go too (for every viewer), so a hidden doc reads exactly like one that doesn't exist.
   */
  filtered(keep: (d: Doc) => boolean): Library {
    const docs = [...this.#docs.values()].filter(keep);
    const kept = new Set(docs.map((d) => d.id));
    const indexes = this.#indexes.map((ix) => {
      const lines: string[] = [];
      const links = new Map<number, string>();
      ix.lines.forEach((line, i) => {
        const target = ix.links.get(i);
        if (target !== undefined && !kept.has(target)) return;
        if (target !== undefined) links.set(lines.length, target);
        lines.push(line);
      });
      return { pack: ix.pack, lines, links };
    });
    return new Library(docs, indexes);
  }

  /**
   * §2.8: the same library with docs replaced by id (a `from` doc read from its repo, a class override) and
   * more docs and index sections added (repos' own `knowledge` paths).
   */
  with(o: {
    replace?: ReadonlyMap<string, Doc>;
    add?: readonly Doc[];
    indexes?: readonly PackIndex[];
  }): Library {
    const docs = [...this.#docs.values()].map((d) => o.replace?.get(d.id) ?? d);
    const ids = new Set(docs.map((d) => d.id));
    for (const d of o.add ?? []) if (!ids.has(d.id)) docs.push(d);
    return new Library(docs, [...this.#indexes, ...(o.indexes ?? [])]);
  }

  /** How many docs this viewer may see. */
  visibleCount(v: Viewer): number {
    let n = 0;
    for (const d of this.#docs.values()) if (visible(d, v)) n++;
    return n;
  }

  /** `knowledge_search`: every word must match somewhere in the doc. */
  search(query: unknown, limit: unknown, v: Viewer): SearchResult {
    if (typeof query !== "string" || query.trim() === "")
      return { ok: false, reason: "query: the words to look for" };
    if (query.length > QUERY_MAX) return { ok: false, reason: `query: at most ${QUERY_MAX} characters` };
    if (/[\r\n]/.test(query)) return { ok: false, reason: "query: one line, no newlines" };
    let n: number = SEARCH_LIMIT.default;
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT.max)
        return { ok: false, reason: `limit: a whole number from 1 to ${SEARCH_LIMIT.max}` };
      n = limit;
    }
    const words = [
      ...new Set(
        query
          .toLowerCase()
          .split(/\s+/u)
          .filter((w) => w !== ""),
      ),
    ].map(term);
    const scored: Array<{ doc: Doc; score: number }> = [];
    for (const doc of this.#docs.values()) {
      if (!visible(doc, v)) continue;
      let score = 0;
      let all = true;
      for (const w of words) {
        const l = doc.lower;
        const s =
          (has(l.title, w) ? 100 : 0) +
          (has(l.headings, w) || has(l.summary, w) ? 10 : 0) +
          Math.min(20, count(l.body, w.word) || (w.stem ? count(l.body, w.stem) : 0));
        if (s === 0) {
          all = false;
          break;
        }
        score += s;
      }
      if (all) scored.push({ doc, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        (a.doc.updated < b.doc.updated ? 1 : a.doc.updated > b.doc.updated ? -1 : 0) ||
        (a.doc.id < b.doc.id ? -1 : 1),
    );
    const top = scored.slice(0, n).map((s) => s.doc);
    if (top.length === 0) return { ok: true, text: `[docs] no doc matches "${query.trim()}"`, docs: [] };
    const out = [`[docs] ${top.length} doc${top.length === 1 ? "" : "s"} match "${query.trim()}"`];
    top.forEach((d, i) => {
      out.push(`${i + 1}. ${headerLine(d, v)}`);
      if (d.summary) out.push(`   Summary: ${d.summary}`);
      let shown = 0;
      for (let j = 0; j < d.lines.length && shown < 2; j++) {
        const line = d.lines[j] as string;
        const lower = line.toLowerCase();
        if (/^#{1,6}\s/.test(line) || !words.some((w) => has(lower, w))) continue;
        out.push(`   L${j + 1}: ${cut(line.trim(), MATCH_LINE_MAX)}`);
        shown++;
      }
    });
    out.push(
      'Read one with mcp__fushi__knowledge_read; if it informs your answer, cite its title and updated date (and its link if it has one), e.g. "<title> (updated <date>)".',
    );
    return { ok: true, text: out.join("\n"), docs: top };
  }

  /** `knowledge_read`: one doc (or `index`), with line numbers, a line range, capped. */
  read(docArg: unknown, startLine: unknown, endLine: unknown, v: Viewer): ReadResult {
    if (typeof docArg !== "string" || docArg.trim() === "")
      return { ok: false, reason: "doc: an id from knowledge_search or the index" };
    const id = docArg.trim();
    if (id === "index") return { ok: true, text: this.index(v) };
    if (id.length > 200 || !DOC_ID.test(id))
      return { ok: false, reason: "bad doc id: use an id from knowledge_search or the index" };
    const doc = this.#docs.get(id);
    if (!doc || !visible(doc, v)) return { ok: false, reason: `No doc ${id}.` };
    const total = doc.lines.length;
    const from = startLine === undefined ? 1 : startLine;
    const to = endLine === undefined ? total : endLine;
    for (const [name, n] of [
      ["startLine", from],
      ["endLine", to],
    ] as const) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
        return { ok: false, reason: `${name}: a whole number from 1` };
    }
    if ((from as number) > Math.max(total, 1)) return { ok: false, reason: `${id} has ${total} lines` };
    if ((to as number) < (from as number)) return { ok: false, reason: "endLine comes before startLine" };
    const last = Math.min(to as number, total);
    const out: string[] = [headerLine(doc, v)];
    let bytes = 0;
    let shown = 0;
    let truncated = false;
    for (let i = (from as number) - 1; i < last; i++) {
      const line = `${String(i + 1).padStart(4)}  ${doc.lines[i] ?? ""}`;
      bytes += Buffer.byteLength(line, "utf8") + 1;
      if (shown >= READ_CAP.lines || bytes > READ_CAP.bytes) {
        truncated = true;
        break;
      }
      out.push(line);
      shown++;
    }
    if (truncated)
      out.push(
        `[cut at ${shown} lines (at most ${READ_CAP.lines} lines and ${READ_CAP.bytes} bytes): read on with startLine ${(from as number) + shown}]`,
      );
    return { ok: true, text: out.join("\n"), doc };
  }

  /** Every loaded pack's index under a `## <pack>` heading; for a group, only headings and lines it may see. */
  index(v: Viewer): string {
    const out: string[] = ["[docs] the knowledge index"];
    for (const ix of this.#indexes) {
      const kept: string[] = [];
      if (profileDef(v.profile).knowledge === "all") kept.push(...ix.lines);
      else {
        let pendingHeadings: string[] = [];
        ix.lines.forEach((line, i) => {
          if (/^#{1,6}\s/.test(line)) {
            const level = (/^#+/.exec(line)?.[0] ?? "#").length;
            pendingHeadings = pendingHeadings.filter((h) => (/^#+/.exec(h)?.[0] ?? "#").length < level);
            pendingHeadings.push(line);
            return;
          }
          const target = ix.links.get(i);
          if (target === undefined) return;
          const doc = this.#docs.get(target);
          if (!doc || !visible(doc, v)) return;
          kept.push(...pendingHeadings, line);
          pendingHeadings = [];
        });
      }
      if (kept.length === 0) continue;
      out.push(`## ${ix.pack}`, ...kept);
    }
    if (out.length === 1) out.push("(no docs here)");
    return out.join("\n");
  }
}

/** One line about a doc: id, title, date, owner, class, link. */
export function headerLine(d: Doc, v: Viewer): string {
  const parts = [d.id, `"${d.title}"`, `updated ${d.updated}`, `owner ${d.owner}`, d.class];
  if (profileDef(v.profile).shows.docAudiences && d.class === "restricted")
    parts[4] = `restricted to ${d.audience.join(", ")}`;
  if (d.link) parts.push(d.link);
  // §2.8: a doc read from a repo names where; links in it are paths in that repo.
  if (d.source?.unavailable) parts.push("unavailable");
  else if (d.source?.commit) parts.push(`from ${d.source.repo} at ${d.source.commit.slice(0, 12)}`);
  return parts.join(" · ");
}

/** A search word, and for a Latin word of 4+ letters a stem (`retry` → `retr`, `rotations` → `rotation`). */
interface Term {
  word: string;
  stem?: string;
}

function term(word: string): Term {
  if (!/^[a-z]{4,}$/.test(word)) return { word };
  const stem = word.replace(/(?:ies|es|s|ing|ed|y)$/, "");
  return stem.length >= 3 && stem !== word ? { word, stem } : { word };
}

function has(hay: string, t: Term): boolean {
  return hay.includes(t.word) || (t.stem !== undefined && hay.includes(t.stem));
}

function count(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1 && n < 20) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
