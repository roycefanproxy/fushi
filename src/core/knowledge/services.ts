// The service index (walkthrough knowledge.md §2.8): from each registered repo that declares
// `services: {files, name}`, the tracked metadata files matching `files` at the repo's read commit, and the
// names each holds at the field path `name` (`resources[].name`): service name → `repo:folder`, the folder
// holding the file. Rebuilt when a repo's read commit moves. Sessions use it two ways: a hint, once per
// service per session, when the owner's message, a group message FUSHI answers or a tool call's arguments
// name a known service exactly (word-boundary match); and `service_lookup`, exact and prefix lookups. Both
// show names and paths only: reading a doc follows that doc's class (the knowledge library), and code
// reads stay with the code tools.
import { posix } from "node:path";
import { parse } from "yaml";
import type { ResolvedRepo } from "../config/schema.ts";
import type { Db } from "../registry/index.ts";
import { offers, profileDef, type SessionProfile } from "../sessions/profile-registry.ts";
import { REPO_DOCS_PACK } from "./doc.ts";
import { type RepoGit, readCommit } from "./reporead.ts";

export interface ServiceEntry {
  name: string;
  repo: string;
  /** The folder holding the metadata file, repo-relative (`.` for the root). */
  folder: string;
  /** The metadata file. */
  file: string;
  /** `<folder>/AGENTS.md`, when the commit has one. */
  agents?: string;
}

/** A repo's own entry docs (repos.yaml `knowledge`), as the hint names them. */
export interface RepoKnowledge {
  path: string;
  docId: string;
}

const MAX_FILES = 5_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_NAMES = 50_000;
const NAME_MAX = 200;
/** Shorter names never hint: too likely to be an ordinary word. */
const HINT_MIN = 3;
const LOOKUP_MAX = 20;
/** The characters a service name token is made of; a name with others is matched by a scan. */
const TOKEN = /[A-Za-z0-9_][A-Za-z0-9_.-]*/g;
const TOKEN_ONLY = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;
const NAME_CHAR = /[A-Za-z0-9_]/;

/** The values at a field path such as `resources[].name` (`[]`: every item of a list). */
export function valuesAt(data: unknown, fieldPath: string): unknown[] {
  let cur: unknown[] = [data];
  for (const seg of fieldPath.split(".")) {
    const each = seg.endsWith("[]");
    const key = each ? seg.slice(0, -2) : seg;
    const next: unknown[] = [];
    for (const v of cur) {
      if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
      const x = (v as Record<string, unknown>)[key];
      if (each) {
        if (Array.isArray(x)) next.push(...x);
      } else if (x !== undefined) next.push(x);
    }
    cur = next;
  }
  return cur;
}

/** The static folder in front of a glob's first wildcard (`services/**\/X.yaml` → `services`), or "". */
export function globPrefix(glob: string): string {
  const segs = glob.split("/");
  const out: string[] = [];
  for (const s of segs.slice(0, -1)) {
    if (/[*?[\]{}]/.test(s)) break;
    out.push(s);
  }
  return out.join("/");
}

/** Whether `text[at..at+len)` stands alone: no name character (or a dot joining one) on either side. */
export function standsAlone(text: string, at: number, len: number): boolean {
  const before = text[at - 1];
  if (before !== undefined && (NAME_CHAR.test(before) || before === "." || before === "-")) return false;
  const after = text[at + len];
  if (after === undefined) return true;
  if (NAME_CHAR.test(after)) return false;
  if (after === "." || after === "-") {
    const next = text[at + len + 1];
    return next === undefined || !NAME_CHAR.test(next);
  }
  return true;
}

interface Built {
  repo: string;
  commit: string;
  key: string;
  entries: ServiceEntry[];
}

export interface ServiceIndexOptions {
  git: RepoGit;
  repos: () => readonly ResolvedRepo[];
  log?: (message: string) => void;
  /** How long a repo's read commit is used before it is looked up again (default 5 s). */
  commitTtlMs?: number;
}

export class ServiceIndex {
  readonly #o: ServiceIndexOptions;
  readonly #built = new Map<string, Built>();
  #byName = new Map<string, ServiceEntry[]>();
  #sorted: string[] = [];
  #scan: string[] = [];
  #running: Promise<void> | undefined;
  #checkedAt = 0;

  constructor(o: ServiceIndexOptions) {
    this.#o = o;
  }

  get size(): number {
    return this.#byName.size;
  }

  /** Rebuilds each declaring repo whose read commit (or declaration) changed since its last build. */
  refresh(force = false): Promise<void> {
    if (this.#running) return this.#running;
    if (!force && Date.now() - this.#checkedAt < (this.#o.commitTtlMs ?? 5_000)) return Promise.resolve();
    this.#running = this.#refresh().finally(() => {
      this.#running = undefined;
      this.#checkedAt = Date.now();
    });
    return this.#running;
  }

  async #refresh(): Promise<void> {
    const repos = this.#o.repos().filter((r) => r.services !== undefined);
    let changed = false;
    for (const repo of repos) {
      const svc = repo.services as NonNullable<ResolvedRepo["services"]>;
      let commit: string | undefined;
      try {
        commit = await readCommit(this.#o.git, repo);
      } catch {
        commit = undefined;
      }
      if (commit === undefined) continue; // keep the last build until the repo reads again
      const key = `${commit}|${svc.files}|${svc.name}|${repo.gitDir}`;
      if (this.#built.get(repo.id)?.key === key) continue;
      try {
        this.#built.set(repo.id, { repo: repo.id, commit, key, entries: await this.#build(repo, commit) });
        changed = true;
      } catch (err) {
        this.#o.log?.(`services: ${repo.id} not indexed: ${(err as Error).message}`);
      }
    }
    for (const id of [...this.#built.keys()])
      if (!repos.some((r) => r.id === id)) {
        this.#built.delete(id);
        changed = true;
      }
    if (changed) this.#reindex();
  }

  async #build(repo: ResolvedRepo, commit: string): Promise<ServiceEntry[]> {
    const svc = repo.services as NonNullable<ResolvedRepo["services"]>;
    const prefix = globPrefix(svc.files);
    const listed = await this.#o.git.lsTree(repo.gitDir, commit, prefix ? [prefix] : undefined);
    const all = new Set(listed.filter((e) => e.type === "blob").map((e) => e.path));
    const files = listed
      .filter((e) => e.type === "blob" && e.mode !== "120000" && posix.matchesGlob(e.path, svc.files))
      .slice(0, MAX_FILES);
    const blobs = await this.#o.git.blobs(repo.gitDir, [...new Set(files.map((e) => e.sha))]);
    const out: ServiceEntry[] = [];
    for (const f of files) {
      const b = blobs.get(f.sha);
      if (!b || b.length > MAX_FILE_BYTES) continue;
      let data: unknown;
      try {
        const text = b.toString("utf8");
        data = /\.json$/i.test(f.path) ? JSON.parse(text) : parse(text, { maxAliasCount: 50 });
      } catch {
        continue;
      }
      const folder = posix.dirname(f.path);
      const agents = folder === "." ? "AGENTS.md" : `${folder}/AGENTS.md`;
      for (const v of valuesAt(data, svc.name)) {
        if (typeof v !== "string") continue;
        const name = v.trim();
        if (name === "" || name.length > NAME_MAX || /[\s\p{Cc}]/u.test(name)) continue;
        out.push({ name, repo: repo.id, folder, file: f.path, ...(all.has(agents) ? { agents } : {}) });
        if (out.length >= MAX_NAMES) return out;
      }
    }
    return out;
  }

  #reindex(): void {
    const by = new Map<string, ServiceEntry[]>();
    for (const b of this.#built.values())
      for (const e of b.entries) {
        const list = by.get(e.name) ?? [];
        if (!list.some((x) => x.repo === e.repo && x.folder === e.folder)) list.push(e);
        by.set(e.name, list);
      }
    this.#byName = by;
    this.#sorted = [...by.keys()].sort();
    this.#scan = this.#sorted.filter((n) => n.length >= HINT_MIN && !TOKEN_ONLY.test(n));
  }

  /** Where a service is. */
  entries(name: string): readonly ServiceEntry[] {
    return this.#byName.get(name) ?? [];
  }

  /** The commit a repo's index was built at. */
  commitOf(repoId: string): string | undefined {
    return this.#built.get(repoId)?.commit;
  }

  /** The known service names `text` names exactly, each standing alone, in order of first appearance. */
  match(text: string): string[] {
    if (this.#byName.size === 0 || text === "") return [];
    const found = new Map<string, number>();
    for (const m of text.matchAll(TOKEN)) {
      let tok = m[0];
      const at = m.index ?? 0;
      const before = text[at - 1];
      if (before === "." || before === "-") continue;
      tok = tok.replace(/[.-]+$/, "");
      if (tok.length >= HINT_MIN && this.#byName.has(tok) && !found.has(tok)) found.set(tok, at);
    }
    for (const n of this.#scan) {
      if (found.has(n)) continue;
      let i = text.indexOf(n);
      while (i >= 0) {
        if (standsAlone(text, i, n.length)) {
          found.set(n, i);
          break;
        }
        i = text.indexOf(n, i + 1);
      }
    }
    return [...found].sort((a, b) => a[1] - b[1]).map(([n]) => n);
  }

  /** `service_lookup`: the exact name, else the names starting with it (at most 20). */
  lookup(q: string): { exact: ServiceEntry[]; prefix: ServiceEntry[]; more: number } {
    const exact = [...this.entries(q)];
    const prefix: ServiceEntry[] = [];
    let more = 0;
    // The sorted names starting with `q` sit together from its insertion point.
    let lo = 0;
    let hi = this.#sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.#sorted[mid] as string) < q) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.#sorted.length && (this.#sorted[i] as string).startsWith(q); i++) {
      const n = this.#sorted[i] as string;
      if (n === q) continue;
      for (const e of this.entries(n)) {
        if (prefix.length < LOOKUP_MAX) prefix.push(e);
        else more++;
      }
    }
    return { exact, prefix, more };
  }
}

/** A repo's `knowledge` paths as docs: their ids in the library. */
export function repoKnowledge(repo: Pick<ResolvedRepo, "id" | "knowledge">): RepoKnowledge[] {
  return (repo.knowledge ?? []).map((k) => {
    const path = typeof k === "string" ? k : k.path;
    return { path, docId: `${REPO_DOCS_PACK}/${repo.id}/${path.replace(/\.md$/i, "")}` };
  });
}

export interface ServiceHintsOptions {
  db: Db;
  index: ServiceIndex;
  repos: () => readonly ResolvedRepo[];
  /** Whether a session in this chat may read a knowledge doc (its class; the library decides). */
  docVisible: (docId: string, profile: SessionProfile, chatId: string) => boolean;
  now?: () => Date;
}

/** The sessions' side of the index: the hints (once per service per session) and `service_lookup`. */
export class ServiceHints {
  readonly #o: ServiceHintsOptions;

  constructor(o: ServiceHintsOptions) {
    this.#o = o;
  }

  /** Whether sessions get `service_lookup` and hints: some repo's index has names. */
  offered(): boolean {
    return this.#o.index.size > 0;
  }

  /** Rebuilds what moved (before a lookup; the daemon's tick keeps it fresh for the hints). */
  refresh(): Promise<void> {
    return this.#o.index.refresh();
  }

  /** One line about where a service is and its docs. */
  line(name: string, profile: SessionProfile, chatId: string): string | undefined {
    const at = this.#o.index.entries(name);
    if (at.length === 0) return undefined;
    const where = at.map((e) => `\`${e.repo}:${e.folder}\``).join(" and ");
    const docs: string[] = [];
    for (const e of at)
      if (e.agents)
        docs.push(
          `\`${e.agents}\`${profileDef(profile).shows.codeReadHints ? ` (code_read in ${e.repo})` : ""}`,
        );
    const repos = [...new Set(at.map((e) => e.repo))];
    for (const id of repos) {
      const repo = this.#o.repos().find((r) => r.id === id);
      if (!repo) continue;
      for (const k of repoKnowledge(repo))
        docs.push(
          this.#o.docVisible(k.docId, profile, chatId)
            ? `\`${k.path}\` (knowledge_read ${k.docId})`
            : `\`${k.path}\``,
        );
    }
    return `\`${name}\` is in ${where}${docs.length > 0 ? `; its docs: ${[...new Set(docs)].join(", ")}` : ""}.`;
  }

  /**
   * The notes for the known services `text` names that this session wasn't told about yet: at most once per
   * service per session (recorded in the registry, so a restart doesn't repeat them). Only for a profile
   * offered `service_lookup` (not coding sessions).
   */
  hints(sessionId: string, profile: SessionProfile, chatId: string, text: string): string[] {
    if (!offers(profile, "service_lookup") || text === "") return [];
    const names = this.#o.index.match(text);
    if (names.length === 0) return [];
    const at = (this.#o.now?.() ?? new Date()).toISOString();
    const take = this.#o.db.prepare(
      "INSERT OR IGNORE INTO session_service_hints (session_id, service, at) VALUES (?, ?, ?)",
    );
    const out: string[] = [];
    for (const n of names.slice(0, 10)) {
      const line = this.line(n, profile, chatId);
      if (line === undefined) continue;
      if (Number(take.run(sessionId, n, at).changes) === 0) continue;
      out.push(line);
    }
    return out;
  }

  /** `service_lookup {name}`: exact and prefix matches, names and paths only. */
  lookup(profile: SessionProfile, chatId: string, args: unknown): { text: string; isError: boolean } {
    const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    const q = typeof a.name === "string" ? a.name.trim() : "";
    if (q.length < 2 || q.length > NAME_MAX || /[\s\p{Cc}]/u.test(q))
      return {
        text: "name: a service name or the start of one (2 to 200 characters, no spaces)",
        isError: true,
      };
    const r = this.#o.index.lookup(q);
    if (r.exact.length === 0 && r.prefix.length === 0)
      return { text: `[services] no service is named "${q}" or starts with it`, isError: false };
    const out: string[] = [];
    if (r.exact.length > 0) out.push(this.line(q, profile, chatId) as string);
    if (r.prefix.length > 0) {
      out.push(`${r.exact.length > 0 ? "Also starting" : "Starting"} with "${q}":`);
      for (const e of r.prefix)
        out.push(`- \`${e.name}\`: \`${e.repo}:${e.folder}\`${e.agents ? ` (\`${e.agents}\`)` : ""}`);
      if (r.more > 0) out.push(`(+${r.more} more: narrow the name)`);
    }
    return { text: out.join("\n"), isError: false };
  }
}
