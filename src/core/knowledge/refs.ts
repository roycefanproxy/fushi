// Knowledge read from registered repos (walkthrough knowledge.md §2.8):
//   - a pack doc with `from: {repo, paths}` keeps its own header (title, summary, class, kind) and takes its
//     body from those tracked files, read at the repo's read commit (./reporead.ts), each under a heading
//     naming its repo path, its relative links made repo-relative; its own body is a local note shown first;
//   - a repo's own `knowledge` paths (repos.yaml) are docs `repo/<repo>/<path>`, owner-only unless the
//     entry marks one `class: group-safe`, under a `## repo <id>` section of the index.
// Both are served through the library like any doc. A repo or a path that is missing makes the doc
// unavailable (its body says so; the owner hears once); the pack still loads. Each file's content hash is
// recorded when the doc is first served; when a later read finds a file changed, the new content is served
// at once and the owner gets one card per new version of the file (Keep, Make owner-only); owner-only docs
// need no question. Make owner-only writes the owner's class override (the registry's
// `knowledge_class_overrides`), which the library applies to every reader.
import { randomBytes } from "node:crypto";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import { memoryNotices, type OnceNotices, withoutCommit } from "../audit/once.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { Db } from "../registry/index.ts";
import {
  type Doc,
  type DocChecks,
  type DocClass,
  demotion,
  holdsSecret,
  MAX_DOC_BYTES,
  REPO_DOCS_PACK,
  UNKNOWN_DATE,
  withBody,
} from "./doc.ts";
import type { Library, PackIndex } from "./library.ts";
import { fileLines, fileTitle, type RepoGit, readCommit, readTracked, sha256 } from "./reporead.ts";

export const KNOWLEDGE_CHOICES = ["keep", "owner_only"] as const;
const BUTTONS: CardButton[] = [
  { label: "Keep", choice: "keep", style: "primary" },
  { label: "Make owner-only", choice: "owner_only" },
];
const NOTICE_TTL_MS = 30 * 24 * 3600_000;
const short = (c: string) => c.slice(0, 12);

export interface KnowledgeRefsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  git: RepoGit;
  repos: () => readonly ResolvedRepo[];
  /** The content checks, as the pack loader runs them: secrets refuse, identifiers make a doc owner-only. */
  checks: () => { secrets: Iterable<string>; identifiers: DocChecks["identifiers"] };
  owner?: Pick<OwnerDm, "sendCard" | "send">;
  out?: Pick<ChatOut, "edit">;
  ownerId?: () => string;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
  /** How long a repo's read commit is used before it is looked up again (default 5 s). */
  commitTtlMs?: number;
  /**
   * What the owner was told about docs unavailable or demoted, by slot (default: this process only); fushid
   * keeps it in the registry, so a restart doesn't tell the same problem again.
   */
  notices?: OnceNotices;
}

interface FileRow {
  doc_id: string;
  path: string;
  repo: string;
  hash: string;
  commit_sha: string;
  noticed_hash: string | null;
}

export interface RefNotice {
  noticeId: string;
  docId: string;
  path: string;
  repo: string;
  fromHash: string;
  toHash: string;
  fromCommit: string;
  toCommit: string;
  state: "pending" | "kept" | "owner_only" | "superseded";
  chatId?: string;
  messageId?: string;
}

interface NoticeRow {
  notice_id: string;
  doc_id: string;
  path: string;
  repo: string;
  from_hash: string;
  to_hash: string;
  from_commit: string;
  to_commit: string;
  state: RefNotice["state"];
  chat_id: string | null;
  message_id: string | null;
}

const toNotice = (r: NoticeRow): RefNotice => ({
  noticeId: r.notice_id,
  docId: r.doc_id,
  path: r.path,
  repo: r.repo,
  fromHash: r.from_hash,
  toHash: r.to_hash,
  fromCommit: r.from_commit,
  toCommit: r.to_commit,
  state: r.state,
  ...(r.chat_id ? { chatId: r.chat_id } : {}),
  ...(r.message_id ? { messageId: r.message_id } : {}),
});

/** The owner's class overrides, by doc id. */
export function classOverrides(db: Db): Map<string, DocClass> {
  const rows = db.prepare("SELECT doc_id, class FROM knowledge_class_overrides").all() as Array<{
    doc_id: string;
    class: DocClass;
  }>;
  return new Map(rows.map((r) => [r.doc_id, r.class]));
}

/** One of the owner's class overrides, as `/fushi knowledge overrides` lists it. */
export interface ClassOverride {
  docId: string;
  cls: DocClass;
  setAt: string;
  setBy: string;
  noticeId?: string;
}

/** The owner's class overrides, oldest first. */
export function listClassOverrides(db: Db): ClassOverride[] {
  const rows = db
    .prepare(
      "SELECT doc_id, class, set_at, set_by, notice_id FROM knowledge_class_overrides ORDER BY set_at, doc_id",
    )
    .all() as Array<{
    doc_id: string;
    class: DocClass;
    set_at: string;
    set_by: string;
    notice_id: string | null;
  }>;
  return rows.map((r) => ({
    docId: r.doc_id,
    cls: r.class,
    setAt: r.set_at,
    setBy: r.set_by,
    ...(r.notice_id ? { noticeId: r.notice_id } : {}),
  }));
}

/** Removes the override of `docId`; false when it has none. */
export function removeClassOverride(db: Db, docId: string): boolean {
  return Number(db.prepare("DELETE FROM knowledge_class_overrides WHERE doc_id = ?").run(docId).changes) > 0;
}

const KNOWLEDGE_USAGE = "Usage: `/fushi knowledge overrides` · `/fushi knowledge reset <n|doc>`";

export function setClassOverride(
  db: Db,
  o: { docId: string; cls: "owner-only"; by: string; at: Date; noticeId?: string },
): void {
  db.prepare(
    `INSERT INTO knowledge_class_overrides (doc_id, class, set_at, set_by, notice_id) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (doc_id) DO UPDATE SET class = excluded.class, set_at = excluded.set_at,
       set_by = excluded.set_by, notice_id = excluded.notice_id`,
  ).run(o.docId, o.cls, o.at.toISOString(), o.by, o.noticeId ?? null);
}

export function getRefNotice(db: Db, noticeId: string): RefNotice | undefined {
  const r = db.prepare("SELECT * FROM knowledge_ref_notices WHERE notice_id = ?").get(noticeId) as
    | NoticeRow
    | undefined;
  return r ? toNotice(r) : undefined;
}

/** A served file's recorded version: the hash the owner has, and the newest one they were told about. */
export function refFile(db: Db, docId: string, path: string): FileRow | undefined {
  return db.prepare("SELECT * FROM knowledge_ref_files WHERE doc_id = ? AND path = ?").get(docId, path) as
    | FileRow
    | undefined;
}

interface Resolved {
  base: Doc;
  commit: string | undefined;
  doc: Doc;
}

interface RepoDocs {
  key: string;
  docs: Doc[];
  index?: PackIndex;
}

export class KnowledgeRefs {
  readonly #o: KnowledgeRefsOptions;
  readonly #resolved = new Map<string, Resolved>();
  readonly #repoDocs = new Map<string, RepoDocs>();
  readonly #commits = new Map<string, { commit: string | undefined; at: number; gitDir: string }>();
  readonly #notices: OnceNotices;
  #version = 0;
  #memo: { base: Library; version: number; lib: Library } | undefined;
  #running: Promise<void> | undefined;
  #again = false;
  readonly #sending = new Set<Promise<void>>();

  constructor(o: KnowledgeRefsOptions) {
    this.#o = o;
    this.#notices = o.notices ?? memoryNotices();
  }

  /** The library sessions read: `base` with its `from` docs read, the repos' own docs, the owner's overrides. */
  library(base: Library): Library {
    const m = this.#memo;
    if (m && m.base === base && m.version === this.#version) return m.lib;
    const replace = new Map<string, Doc>();
    for (const d of base.all()) {
      const r = this.#resolved.get(d.id);
      if (d.from && r && r.base === d) replace.set(d.id, r.doc);
    }
    const add: Doc[] = [];
    const indexes: PackIndex[] = [];
    for (const r of this.#repoDocs.values()) {
      add.push(...r.docs);
      if (r.index) indexes.push(r.index);
    }
    let overrides = new Map<string, DocClass>();
    try {
      overrides = classOverrides(this.#o.db);
    } catch (err) {
      this.#o.log?.(`knowledge: overrides not read: ${(err as Error).message}`);
    }
    for (const [id, cls] of overrides) {
      const d = replace.get(id) ?? base.get(id) ?? add.find((x) => x.id === id);
      if (!d || d.class === cls) continue;
      const next = { ...d, class: cls, audience: [] };
      const i = add.indexOf(d);
      if (i >= 0) add[i] = next;
      else replace.set(id, next);
    }
    const lib = base.with({ replace, add, indexes });
    this.#memo = { base, version: this.#version, lib };
    return lib;
  }

  /**
   * Reads every `from` doc of `base` and every repo's own knowledge whose read commit moved (or that is new)
   * since the last read; then checks the served files for changes. One read at a time; a call during a read
   * waits for it and one more.
   */
  refresh(base: Library): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const run = async () => {
      try {
        do {
          this.#again = false;
          await this.#refresh(base);
        } while (this.#again);
      } finally {
        this.#running = undefined;
      }
    };
    this.#running = run();
    return this.#running;
  }

  async #refresh(base: Library): Promise<void> {
    const repos = this.#o.repos();
    const fromDocs = base.all().filter((d) => d.from !== undefined);
    const byRepo = new Map<string, Doc[]>();
    for (const d of fromDocs)
      byRepo.set(d.from?.repo as string, [...(byRepo.get(d.from?.repo as string) ?? []), d]);
    const changed: Doc[] = [];
    const ids = new Set([
      ...byRepo.keys(),
      ...repos.filter((r) => (r.knowledge ?? []).length > 0).map((r) => r.id),
    ]);
    for (const id of ids) {
      const repo = repos.find((r) => r.id === id);
      const docs = byRepo.get(id) ?? [];
      let commit: string | undefined;
      let why: string | undefined;
      if (!repo) why = `repo ${id} isn't registered`;
      else {
        try {
          commit = await this.#commit(repo);
        } catch (err) {
          why = `${id} couldn't be read (${(err as Error).message.slice(0, 120)})`;
        }
        if (commit === undefined && why === undefined)
          why = `${id} has no fetched ${repo.defaultBranch} yet (refs/remotes/origin/${repo.defaultBranch})`;
      }
      for (const d of docs) {
        const had = this.#resolved.get(d.id);
        if (
          had &&
          had.base === d &&
          had.commit === commit &&
          (commit !== undefined || had.doc.source?.unavailable === why)
        )
          continue;
        const doc =
          repo && commit
            ? await this.#readFrom(d, repo, commit)
            : this.#unavailable(d, why ?? "unavailable", id);
        this.#resolved.set(d.id, { base: d, commit, doc });
        this.#version++;
        if (doc.source && !doc.source.unavailable) changed.push(doc);
      }
      if (repo && (repo.knowledge ?? []).length > 0) {
        const key = `${commit ?? why}|${JSON.stringify(repo.knowledge)}|${repo.name}`;
        if (this.#repoDocs.get(id)?.key !== key) {
          const r = commit ? await this.#readRepoDocs(repo, commit, key) : { key, docs: [] };
          if (!commit)
            this.#tell(`knowledge-repo:${id}`, why ?? "", `${id}'s knowledge docs are unavailable: ${why}.`);
          else this.#notices.clear(`knowledge-repo:${id}`);
          this.#repoDocs.set(id, r);
          this.#version++;
          changed.push(...r.docs.filter((d) => d.source && !d.source.unavailable));
        }
      }
    }
    for (const id of [...this.#resolved.keys()])
      if (!fromDocs.some((d) => d.id === id)) this.#resolved.delete(id);
    for (const id of [...this.#repoDocs.keys()])
      if (!repos.some((r) => r.id === id && (r.knowledge ?? []).length > 0)) {
        this.#repoDocs.delete(id);
        this.#version++;
      }
    // A doc read anew whose files were served before: a changed one gets its notice now, not at the next read.
    if (changed.length > 0) {
      const lib = this.library(base);
      for (const d of changed) {
        const cur = lib.get(d.id);
        if (cur) this.#check(cur, false);
      }
    }
  }

  async #commit(repo: ResolvedRepo): Promise<string | undefined> {
    const ttl = this.#o.commitTtlMs ?? 5_000;
    const c = this.#commits.get(repo.id);
    if (c && c.gitDir === repo.gitDir && Date.now() - c.at < ttl) return c.commit;
    const commit = await readCommit(this.#o.git, repo);
    this.#commits.set(repo.id, { commit, at: Date.now(), gitDir: repo.gitDir });
    return commit;
  }

  async #readFrom(d: Doc, repo: ResolvedRepo, commit: string): Promise<Doc> {
    const paths = d.from?.paths ?? [];
    let r: Awaited<ReturnType<typeof readTracked>>;
    try {
      r = await readTracked(this.#o.git, repo.gitDir, commit, paths);
    } catch (err) {
      return this.#unavailable(
        d,
        `its files couldn't be read (${(err as Error).message.slice(0, 120)})`,
        repo.id,
        commit,
      );
    }
    if (!r.ok) return this.#unavailable(d, r.reason, repo.id, commit);
    let bytes = 0;
    for (const b of r.files.values()) bytes += b.length;
    if (bytes > MAX_DOC_BYTES)
      return this.#unavailable(d, `its files hold more than ${MAX_DOC_BYTES / 1024} KiB`, repo.id, commit);
    const note = trimBlank(d.note ?? []);
    const lines: string[] = note.length > 0 ? [...note, ""] : [];
    for (const p of paths) lines.push(...fileLines(repo.id, commit, p, r.files.get(p) as Buffer), "");
    if (lines.at(-1) === "") lines.pop();
    // The checks read what the pack and the repo wrote, not fushid's headings (a commit hash in a heading
    // can look like a long numeric ID).
    const text = [...note, ...paths.map((p) => (r.files.get(p) as Buffer).toString("utf8"))].join("\n");
    const checks = this.#o.checks();
    if (holdsSecret(text, checks.secrets))
      return this.#unavailable(d, "its files hold a known secret value", repo.id, commit);
    let cls = d.class;
    const demoted = demotion(text, cls, checks.identifiers);
    if (demoted) {
      cls = "owner-only";
      this.#tell(
        `knowledge-demoted:${d.id}`,
        demoted,
        `${d.id}: ${demoted}, read from ${repo.id} at ${short(commit)}.`,
      );
    } else this.#notices.clear(`knowledge-demoted:${d.id}`);
    const updated = await this.#lastChange(repo, commit, paths);
    this.#notices.clear(`knowledge-unavailable:${d.id}`);
    return withBody(
      {
        ...d,
        class: cls,
        audience: cls === "restricted" ? d.audience : [],
        updated,
        source: {
          repo: repo.id,
          commit,
          files: paths.map((p) => ({ path: p, hash: sha256(r.files.get(p) as Buffer) })),
        },
      },
      lines,
    );
  }

  async #readRepoDocs(repo: ResolvedRepo, commit: string, key: string): Promise<RepoDocs> {
    const docs: Doc[] = [];
    const lines: string[] = [];
    const links = new Map<number, string>();
    const checks = this.#o.checks();
    for (const item of repo.knowledge ?? []) {
      const path = typeof item === "string" ? item : item.path;
      const declared: DocClass = typeof item === "string" ? "owner-only" : item.class;
      const id = `${REPO_DOCS_PACK}/${repo.id}/${path.replace(/\.md$/i, "")}`;
      const base: Doc = {
        id,
        pack: REPO_DOCS_PACK,
        path: `${repo.id}/${path}`,
        title: (typeof item === "string" ? undefined : item.title) ?? path,
        owner: repo.name,
        updated: UNKNOWN_DATE,
        kind: "reference",
        class: declared,
        audience: [],
        lines: [],
        lower: { title: "", summary: "", headings: "", body: "" },
      };
      let doc: Doc;
      let r: Awaited<ReturnType<typeof readTracked>> | undefined;
      try {
        r = await readTracked(this.#o.git, repo.gitDir, commit, [path]);
      } catch (err) {
        doc = this.#unavailable(
          withBody(base, []),
          `it couldn't be read (${(err as Error).message.slice(0, 120)})`,
          repo.id,
          commit,
        );
      }
      if (r && !r.ok) doc = this.#unavailable(withBody(base, []), r.reason, repo.id, commit);
      else if (r?.ok) {
        const buf = r.files.get(path) as Buffer;
        const body = fileLines(repo.id, commit, path, buf);
        const text = buf.toString("utf8");
        const t = fileTitle(path, buf);
        const title = (typeof item === "string" ? undefined : item.title) ?? t.title ?? path;
        let cls = declared;
        const demoted = demotion(text, cls, checks.identifiers);
        if (demoted) {
          cls = "owner-only";
          this.#tell(
            `knowledge-demoted:${id}`,
            demoted,
            `${id}: ${demoted}, read from ${repo.id} at ${short(commit)}.`,
          );
        } else this.#notices.clear(`knowledge-demoted:${id}`);
        if (buf.length > MAX_DOC_BYTES)
          doc = this.#unavailable(
            withBody(base, []),
            `larger than ${MAX_DOC_BYTES / 1024} KiB`,
            repo.id,
            commit,
          );
        else if (holdsSecret(text, checks.secrets))
          doc = this.#unavailable(withBody(base, []), "it holds a known secret value", repo.id, commit);
        else {
          this.#notices.clear(`knowledge-unavailable:${id}`);
          doc = withBody(
            {
              ...base,
              title,
              ...(t.summary ? { summary: t.summary } : {}),
              class: cls,
              updated: await this.#lastChange(repo, commit, [path]),
              source: { repo: repo.id, commit, files: [{ path, hash: sha256(buf) }] },
            },
            body,
          );
        }
      }
      doc ??= this.#unavailable(withBody(base, []), "it couldn't be read", repo.id, commit);
      docs.push(doc);
      links.set(lines.length, id);
      lines.push(`- [${doc.title}](${path})${doc.summary ? `: ${doc.summary}` : ""}`);
    }
    return { key, docs, index: { pack: `${REPO_DOCS_PACK} ${repo.id}`, lines, links } };
  }

  async #lastChange(repo: ResolvedRepo, commit: string, paths: readonly string[]): Promise<string> {
    try {
      return (await this.#o.git.lastChange?.(repo.gitDir, commit, paths)) ?? UNKNOWN_DATE;
    } catch {
      return UNKNOWN_DATE;
    }
  }

  /** The doc as unavailable: its note, then why; the owner hears once per reason (whatever the commit). */
  #unavailable(d: Doc, reason: string, repo: string, commit?: string): Doc {
    this.#tell(
      `knowledge-unavailable:${d.id}`,
      withoutCommit(reason, commit),
      `Knowledge doc ${d.id} («${d.title}») is unavailable: ${reason}.`,
    );
    const note = trimBlank(d.note ?? []);
    return withBody(
      {
        ...d,
        source: { repo, ...(commit ? { commit } : {}), files: [], unavailable: reason },
      },
      [...note, ...(note.length > 0 ? [""] : []), `[unavailable: ${reason}]`],
    );
  }

  /** One owner line per slot and value (a doc unavailable for one reason is told once, across restarts). */
  #tell(slot: string, value: string, line: string): void {
    if (!this.#notices.claim(slot, value)) return;
    this.#o.audit.write({
      actor: "fushid",
      kind: "knowledge.ref",
      decision: "notice",
      reason: line.slice(0, 300),
    });
    void this.#o.owner?.send({ form: "text", text: line }).catch(() => undefined);
  }

  /** Resolves once the change cards on their way are sent (tests, a clean stop). */
  async idle(): Promise<void> {
    while (this.#sending.size > 0) await Promise.all([...this.#sending]);
  }

  /** Docs a session was just given (a search hit, a read): their files' versions recorded, changes noticed. */
  served(docs: readonly Doc[]): void {
    for (const d of docs) {
      try {
        this.#check(d, true);
      } catch (err) {
        this.#o.log?.(`knowledge: ${d.id} not checked: ${(err as Error).message}`);
      }
    }
  }

  #check(d: Doc, record: boolean): void {
    const src = d.source;
    if (!src || src.unavailable || !src.commit) return;
    const db = this.#o.db;
    const at = this.#now().toISOString();
    for (const f of src.files) {
      const row = refFile(db, d.id, f.path);
      if (!row) {
        if (record)
          db.prepare(
            `INSERT INTO knowledge_ref_files (doc_id, path, repo, hash, commit_sha, first_served_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(d.id, f.path, src.repo, f.hash, src.commit, at, at);
        continue;
      }
      if (row.hash === f.hash || row.noticed_hash === f.hash) continue;
      if (d.class === "owner-only") {
        // Only the owner reads it: nothing to ask.
        db.prepare(
          "UPDATE knowledge_ref_files SET hash = ?, commit_sha = ?, noticed_hash = NULL, updated_at = ? WHERE doc_id = ? AND path = ?",
        ).run(f.hash, src.commit, at, d.id, f.path);
        continue;
      }
      db.prepare(
        "UPDATE knowledge_ref_notices SET state = 'superseded' WHERE doc_id = ? AND path = ? AND state = 'pending'",
      ).run(d.id, f.path);
      const existing = db
        .prepare("SELECT * FROM knowledge_ref_notices WHERE doc_id = ? AND path = ? AND to_hash = ?")
        .get(d.id, f.path, f.hash) as NoticeRow | undefined;
      let notice: RefNotice;
      if (existing) {
        db.prepare(
          "UPDATE knowledge_ref_notices SET state = 'pending', from_hash = ?, from_commit = ? WHERE notice_id = ? AND state = 'superseded'",
        ).run(row.hash, row.commit_sha, existing.notice_id);
        notice = getRefNotice(db, existing.notice_id) as RefNotice;
        if (notice.state !== "pending") continue;
      } else {
        const noticeId = this.#o.newId?.() ?? `kn_${randomBytes(6).toString("hex")}`;
        db.prepare(
          `INSERT INTO knowledge_ref_notices (notice_id, doc_id, path, repo, from_hash, to_hash, from_commit,
             to_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(noticeId, d.id, f.path, src.repo, row.hash, f.hash, row.commit_sha, src.commit, at);
        notice = getRefNotice(db, noticeId) as RefNotice;
      }
      db.prepare(
        "UPDATE knowledge_ref_files SET noticed_hash = ?, updated_at = ? WHERE doc_id = ? AND path = ?",
      ).run(f.hash, at, d.id, f.path);
      this.#o.audit.write({
        actor: "fushid",
        kind: "knowledge.changed",
        decision: "noticed",
        refs: {
          doc: d.id,
          path: f.path,
          repo: src.repo,
          from: row.commit_sha,
          to: src.commit,
          notice: notice.noticeId,
        },
      });
      // Never waited for by the read that found it: the new version is served at once.
      const sending = this.#sendCard(notice, d)
        .catch((err: unknown) =>
          this.#o.log?.(`knowledge: notice ${notice.noticeId} not sent: ${(err as Error).message}`),
        )
        .finally(() => this.#sending.delete(sending));
      this.#sending.add(sending);
    }
  }

  #card(
    n: RefNotice,
    d: Pick<Doc, "title" | "class" | "link">,
    stat: string,
    token: ReturnType<typeof issueCardToken>,
  ) {
    const cls = d.class === "restricted" ? "restricted" : "group-safe";
    return {
      form: "approval",
      title: "Knowledge changed upstream",
      summary: `Knowledge doc «${d.title}» changed upstream (\`${n.path}\`), still ${cls}?`,
      action: `knowledge ${n.docId} ${n.path} ${short(n.toCommit)}`,
      reasons: [
        `Diff: ${stat || "changed"} · ${n.repo} ${short(n.fromCommit)}..${short(n.toCommit)} -- ${n.path}`,
        ...(d.link ? [`Source: ${d.link}`] : []),
        `Sessions read the new version already. Keep: it stays ${cls}. Make owner-only: from now on only your DM reads ${n.docId}.`,
      ],
      token,
      buttons: BUTTONS,
    } satisfies OutboundMessage & { form: "approval" };
  }

  async #stat(n: RefNotice): Promise<string> {
    const repo = this.#o.repos().find((r) => r.id === n.repo);
    if (!repo || !this.#o.git.shortstat) return "";
    try {
      return await this.#o.git.shortstat(repo.gitDir, n.fromCommit, n.toCommit, n.path);
    } catch {
      return "";
    }
  }

  async #sendCard(n: RefNotice, d: Doc): Promise<void> {
    const owner = this.#o.owner;
    if (!owner) return;
    const stat = await this.#stat(n);
    const box: { token?: ReturnType<typeof issueCardToken> } = {};
    const r = await owner.sendCard((chatId) => {
      box.token = issueCardToken(this.#o.db, {
        purpose: "knowledge",
        refId: n.noticeId,
        chatId,
        choices: KNOWLEDGE_CHOICES,
        ttlMs: NOTICE_TTL_MS,
        now: this.#now(),
      });
      return this.#card(n, d, stat, box.token);
    });
    if (!r.ok || !box.token) {
      this.#o.log?.(`knowledge: notice ${n.noticeId} not sent: ${r.ok ? "no token" : r.reason}`);
      return;
    }
    bindCardToken(this.#o.db, box.token, r.sent.messageId);
    this.#o.db
      .prepare("UPDATE knowledge_ref_notices SET chat_id = ?, message_id = ? WHERE notice_id = ?")
      .run(r.sent.chatId, r.sent.messageId, n.noticeId);
  }

  /**
   * `/fushi knowledge …` (the owner's DM; fushid parses it, never a model): `overrides` (or nothing) lists
   * the owner's class overrides, numbered; `reset <n|doc>` removes one, so every reader gets the doc with
   * its own class again (audited `knowledge.override_reset`).
   */
  command(args: readonly string[], by: string): string {
    const [sub, which, ...extra] = args;
    const verb = sub?.toLowerCase();
    if (verb === undefined || (verb === "overrides" && which === undefined)) return this.#overridesText();
    if (verb === "reset" && which !== undefined && extra.length === 0) return this.resetOverride(which, by);
    return KNOWLEDGE_USAGE;
  }

  #overridesText(): string {
    const list = listClassOverrides(this.#o.db);
    if (list.length === 0)
      return "No knowledge overrides: every doc reads with its own class. A change notice's Make owner-only sets one.";
    const lines = list.map((o, i) => {
      const own = this.#ownClass(o.docId);
      return `${i + 1}. \`${o.docId}\` · ${o.cls} since ${o.setAt.slice(0, 16).replace("T", " ")}${own && own !== o.cls ? ` · its own class: ${own}` : ""}`;
    });
    return [
      "Knowledge overrides (set by your Make owner-only on a change notice):",
      ...lines,
      "`/fushi knowledge reset <n>` takes one back: the doc reads with its own class again.",
    ].join("\n");
  }

  /** Removes the owner's override of a doc (by its number in the list, or its id). */
  resetOverride(which: string, by: string): string {
    const list = listClassOverrides(this.#o.db);
    const n = /^\d{1,4}$/.test(which) ? Number(which) : undefined;
    const o = n !== undefined ? list[n - 1] : list.find((x) => x.docId === which);
    if (!o)
      return `No override ${n !== undefined ? `numbered ${n}` : `for \`${which.slice(0, 120)}\``}. \`/fushi knowledge overrides\` lists them.`;
    if (!removeClassOverride(this.#o.db, o.docId)) return `\`${o.docId}\` has no override any more.`;
    this.#version++;
    this.#o.audit.write({
      actor: by,
      kind: "knowledge.override_reset",
      decision: "removed",
      refs: { doc: o.docId, class: o.cls, setAt: o.setAt, ...(o.noticeId ? { notice: o.noticeId } : {}) },
    });
    const own = this.#ownClass(o.docId);
    return `Reset: \`${o.docId}\` reads with its own class again${own ? ` (${own})` : ""}.`;
  }

  /** A doc's class without the owner's override (its header, demoted by the content checks), if known. */
  #ownClass(id: string): DocClass | undefined {
    const r = this.#resolved.get(id);
    if (r) return r.doc.class;
    for (const x of this.#repoDocs.values()) {
      const d = x.docs.find((y) => y.id === id);
      if (d) return d.class;
    }
    return this.#memo?.base.get(id)?.class;
  }

  /** The owner's tap on a change notice (the intake checked the owner and the token). */
  async click(i: { noticeId: string; choice: string; by: string }): Promise<void> {
    const db = this.#o.db;
    const n = getRefNotice(db, i.noticeId);
    if (!n) return;
    const at = this.#now();
    const cur = this.#memo?.lib.get(n.docId);
    const doc = {
      title: cur?.title ?? n.docId,
      class: "group-safe" as DocClass,
      ...(cur?.link ? { link: cur.link } : {}),
    };
    let resolved: string;
    let outcome: "approved" | "denied" | "cancelled";
    if (n.state !== "pending") {
      resolved = n.state === "superseded" ? "A newer change has its own card." : "Already answered.";
      outcome = "cancelled";
    } else if (i.choice === "keep" || i.choice === "owner_only") {
      const state = i.choice === "keep" ? "kept" : "owner_only";
      db.prepare(
        "UPDATE knowledge_ref_notices SET state = ?, decided_at = ?, decided_by = ? WHERE notice_id = ? AND state = 'pending'",
      ).run(state, at.toISOString(), i.by, n.noticeId);
      db.prepare(
        `UPDATE knowledge_ref_files SET hash = ?, commit_sha = ?, noticed_hash = NULL, updated_at = ?
         WHERE doc_id = ? AND path = ? AND hash = ?`,
      ).run(n.toHash, n.toCommit, at.toISOString(), n.docId, n.path, n.fromHash);
      if (state === "owner_only") {
        setClassOverride(db, { docId: n.docId, cls: "owner-only", by: i.by, at, noticeId: n.noticeId });
        this.#version++;
      }
      this.#o.audit.write({
        actor: i.by,
        kind: "knowledge.changed",
        decision: state,
        refs: { doc: n.docId, path: n.path, notice: n.noticeId, to: n.toCommit },
      });
      resolved =
        state === "kept"
          ? `Kept: ${n.docId} stays as it is.`
          : `Made owner-only: only your DM reads ${n.docId} now (\`/fushi knowledge reset ${n.docId}\` undoes it).`;
      outcome = state === "kept" ? "approved" : "denied";
    } else return;
    const out = this.#o.out;
    if (!out || !n.chatId || !n.messageId) return;
    const token = issueCardToken(db, {
      purpose: "knowledge",
      refId: n.noticeId,
      chatId: n.chatId,
      choices: [],
      ttlMs: 0,
      now: at,
    });
    try {
      await out.edit(
        n.chatId,
        n.messageId,
        { ...this.#card(n, doc, "", token), buttons: [], resolved, outcome },
        { dmWith: this.#o.ownerId?.() ?? "" },
      );
    } catch (err) {
      this.#o.log?.(`knowledge: card ${n.messageId} not resolved: ${(err as Error).message}`);
    }
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }
}

/** Lines without leading and trailing blank ones. */
function trimBlank(lines: readonly string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] as string).trim() === "") a++;
  while (b > a && (lines[b - 1] as string).trim() === "") b--;
  return lines.slice(a, b);
}
