// Managing the lock's skill lists (skills management, owner decisions 2026-11-28): `/fushi skills available
// | enable | disable | show` in the owner's DM and `fushi skills …` at the terminal (the console's
// `skills.*`), the same verbs and lines. Only fushid writes the lock, and only on the owner's command: a
// backup beside it, the YAML edited in place (./lock.ts `writeSkillEntry`), an audit row (`skills.enable`
// or `skills.disable`: the kind, the entry, its source and commit). The lock is read live, so new sessions
// get the change; running ones keep the skills they started with.
//
// Names, as the lock reads them: `<source>:<skill>` is a pinned source's skill; a bare name is a loaded
// pack's skill (owner) or the repo's own (coding/<repo>, at each session's base commit). A bare name no pack
// (or the repo) has is taken as the one pinned source that has it; two such sources make it ambiguous.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse } from "yaml";
import type { AuditLog } from "../audit/index.ts";
import { ConfigWriteRefused } from "../config/write.ts";
import type { SourceGit } from "./git.ts";
import {
  type Lock,
  type LockSource,
  parseSkillEntry,
  SKILL_ENTRY,
  type SkillKind,
  skillsFor,
  writeSkillEntry,
} from "./lock.ts";
import { findSkills, REPO_PLUGIN, type SnapshotInfo } from "./sources.ts";

/** How much of a SKILL.md `show` returns. */
export const SHOW_MAX_CHARS = 3000;
/** A description, in the listing. */
const DESCRIPTION_CHARS = 100;

/** A coding repo whose sessions get skills (`allow: code`). */
export interface CodingRepo {
  id: string;
  /** Its `skillsDir` (repos.yaml), when it has one. */
  skillsDir?: string;
  gitDir: string;
  defaultBranch: string;
}

export interface CatalogueSkill {
  name: string;
  /** What `enable` takes for it: `<source>:<name>`, or the bare name (a pack's, the repo's own). */
  entry: string;
  /** Its folder in the source or repo (`skills/alpha`); a pack's: the pack's name. */
  folder?: string;
  description?: string;
  /** The kinds it is on for. */
  on: string[];
}

export interface CatalogueGroup {
  from: "source" | "packs" | "repo";
  /** The source's id, `packs`, or the repo's id. */
  id: string;
  /** The commit its skills are read at (a source's pin, a repo's read commit). */
  commit?: string;
  /** Why its skills can't be listed (not pinned, no snapshot yet, no skills folder, …). */
  note?: string;
  /** The kinds its skills can be enabled for. */
  kinds: string[];
  skills: CatalogueSkill[];
}

export interface Catalogue {
  /** The kinds skills can be enabled for: owner, then each coding repo. */
  kinds: string[];
  groups: CatalogueGroup[];
}

export interface SkillManagerOptions {
  lockFile: string;
  lock: Pick<LockSource, "current">;
  /** A pinned source's snapshot when it's there and whole (SkillSets `snapshot`). */
  snapshot: (id: string, commit: string) => SnapshotInfo | undefined;
  /** The source ids in the persona config's `skills.sources` (read live). */
  configured: () => readonly string[];
  /** The loaded packs' skills. */
  packSkills: () => ReadonlyArray<{ pack: string; name: string; dir: string }>;
  /** The coding repos (`allow: code`), now. */
  repos: () => readonly CodingRepo[];
  /** Git for a repo's own skills at its read commit (objects only). */
  repoGit?: Pick<SourceGit, "resolve" | "lsTree" | "blobs">;
  audit: Pick<AuditLog, "write">;
  /** One lock writer at a time (the pins': SkillSources `exclusive`). */
  exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The lock changed: what reads it picks it up. */
  changed?: () => void;
  now?: () => Date;
}

/** A reply: `ok` false for a refusal; `changed` when the lock was written. */
export interface Reply {
  ok: boolean;
  changed: boolean;
  text: string;
}

type Where =
  | { from: "source"; id: string; commit: string; folder: string; file: string }
  | { from: "pack"; pack: string; file: string; dir: string }
  | { from: "repo"; repo: CodingRepo; commit: string; folder: string };

interface RepoSkills {
  commit?: string;
  note?: string;
  skills: Record<string, string>;
  descriptions: Record<string, string>;
}

/** What `#check` found: why not, nothing to change, or the change to write. */
type Checked =
  | { refusal: string }
  | { noop: string; entry: string }
  | { go: { kind: SkillKind; entry: string; list: string[]; lock: Lock; where: Where | undefined } };

/** `preview`: why not; nothing would change; or the entry, its kind, where it comes from and what it does. */
export type Preview =
  | { ok: false; text: string }
  | { ok: true; noop: true; entry: string; text: string }
  | {
      ok: true;
      noop: false;
      kind: SkillKind;
      entry: string;
      /** Where it comes from, for the card (`team at 1a2b3c4d5e6f (skills/beta)`, `pack acme`). */
      from: string;
      /** Where it comes from, exactly (a source's full pinned commit, a repo's read commit): a tap's check. */
      place: string;
      description?: string;
    };

const short = (c: string | undefined) => (c ? c.slice(0, 12) : "none");
/** A description, on a change's card. */
export const PREVIEW_DESCRIPTION_CHARS = 160;

/** Where an entry comes from: the card's words, and the exact place a tap checks again. */
function placeOf(
  where: Where | undefined,
  entry: string,
  ref: { source?: string | undefined; name: string },
  kind: SkillKind,
  lock: Lock,
  content?: string,
): { from: string; place: string } {
  switch (where?.from) {
    case "source":
      return {
        from: `${where.id} at ${short(where.commit)} (${where.folder})`,
        place: `source ${where.id}@${where.commit} ${where.folder}`,
      };
    case "pack":
      return { from: `pack ${where.pack}`, place: `pack ${where.pack} ${ref.name}` };
    case "repo":
      // By the folder's content, not the read commit: an unrelated fetch keeps the card good.
      return {
        from: `${where.repo.id}'s own (read at each session's base commit)`,
        place: `repo ${where.repo.id} ${where.folder} ${content ?? `@${where.commit}`}`,
      };
    default: {
      const pin = ref.source ? lock.pins.get(ref.source) : undefined;
      return {
        from: ref.source
          ? `${ref.source} at ${short(pin)}`
          : kind === "owner"
            ? "a pack's (not loaded now)"
            : `${kind.slice("coding/".length)}'s own (not found now)`,
        place: `lock ${entry}${pin ? `@${pin}` : ""}`,
      };
    }
  }
}
const KIND = /^coding\/(.+)$/;

export class SkillManager {
  readonly #o: SkillManagerOptions;
  /** SKILL.md descriptions of immutable snapshots and repo commits, by folder. */
  readonly #described = new Map<string, Record<string, string>>();

  constructor(o: SkillManagerOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  // ─── the catalogue ─────────────────────────────────────────────────────────

  /** Every skill that can be enabled, by where it comes from, marked on per kind. */
  async catalogue(): Promise<Catalogue> {
    const lock = this.#o.lock.current();
    const repos = this.#o.repos();
    const kinds = ["owner", ...repos.map((r) => `coding/${r.id}`).sort()];
    const packs = this.#o.packSkills();
    const lists = new Map(
      kinds.map((k) => [
        k,
        skillsFor(
          lock,
          k as SkillKind,
          packs.map((p) => p.name),
        ),
      ]),
    );
    const onFor = (entry: string, among: readonly string[]) =>
      among.filter((k) => lists.get(k)?.includes(entry));
    const groups: CatalogueGroup[] = [];
    for (const id of this.#sourceIds(lock)) {
      const commit = lock.pins.get(id);
      const g: CatalogueGroup = { from: "source", id, kinds, skills: [] };
      if (!commit) g.note = "not pinned yet: an update card (or `/fushi skills check`) offers its head";
      else {
        g.commit = commit;
        const snap = this.#o.snapshot(id, commit);
        if (!snap) g.note = `its snapshot at ${short(commit)} isn't written yet`;
        else {
          const desc = this.#snapshotDescriptions(snap);
          for (const [name, folder] of Object.entries(snap.skills).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
            const entry = `${id}:${name}`;
            g.skills.push({
              name,
              entry,
              folder,
              ...(desc[name] ? { description: desc[name] } : {}),
              on: onFor(entry, kinds),
            });
          }
        }
      }
      groups.push(g);
    }
    const packGroup: CatalogueGroup = { from: "packs", id: "packs", kinds: ["owner"], skills: [] };
    for (const p of [...packs].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const d = skillDescription(readText(join(p.dir, "SKILL.md")));
      packGroup.skills.push({
        name: p.name,
        entry: p.name,
        folder: p.pack,
        ...(d ? { description: d } : {}),
        on: onFor(p.name, ["owner"]),
      });
    }
    groups.push(packGroup);
    for (const repo of [...repos].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const kind = `coding/${repo.id}`;
      const rs = await this.#repoSkills(repo);
      const g: CatalogueGroup = { from: "repo", id: repo.id, kinds: [kind], skills: [] };
      if (rs.commit) g.commit = rs.commit;
      if (rs.note) g.note = rs.note;
      for (const [name, folder] of Object.entries(rs.skills).sort((a, b) => (a[0] < b[0] ? -1 : 1)))
        g.skills.push({
          name,
          entry: name,
          folder,
          ...(rs.descriptions[name] ? { description: rs.descriptions[name] } : {}),
          on: onFor(name, [kind]),
        });
      groups.push(g);
    }
    return { kinds, groups };
  }

  /** Per kind, how many skills it could have and doesn't (for the bare `/fushi skills`). */
  async offCounts(): Promise<Array<{ kind: string; count: number }>> {
    const c = await this.catalogue();
    return c.kinds.map((kind) => ({
      kind,
      count: c.groups
        .filter((g) => g.kinds.includes(kind))
        .reduce((n, g) => n + g.skills.filter((s) => !s.on.includes(kind)).length, 0),
    }));
  }

  /** `available [<source>]`: the catalogue (one source's group when named); a refusal for an unknown one. */
  async available(source?: string): Promise<{ ok: boolean; catalogue: Catalogue; text?: string }> {
    const c = await this.catalogue();
    if (source === undefined) return { ok: true, catalogue: c };
    const groups = c.groups.filter((g) => g.from === "source" && g.id === source);
    if (groups.length === 0) {
      const ids = c.groups.filter((g) => g.from === "source").map((g) => g.id);
      return {
        ok: false,
        catalogue: { ...c, groups: [] },
        text: `No skills source \`${source.slice(0, 60)}\`${ids.length > 0 ? ` (sources: ${ids.join(", ")})` : " (config.yaml's `skills.sources` has none)"}.`,
      };
    }
    return { ok: true, catalogue: { ...c, groups } };
  }

  #sourceIds(lock: Lock): string[] {
    return [...new Set([...this.#o.configured(), ...lock.pins.keys()])].sort();
  }

  #snapshotDescriptions(snap: SnapshotInfo): Record<string, string> {
    const have = this.#described.get(snap.dir);
    if (have) return have;
    const out: Record<string, string> = {};
    for (const [name, folder] of Object.entries(snap.skills)) {
      const d = skillDescription(readText(join(snap.tree, folder, "SKILL.md")));
      if (d) out[name] = d;
    }
    this.#described.set(snap.dir, out);
    return out;
  }

  /** A coding repo's own skills at its read commit (its default branch as last fetched), from git objects. */
  async #repoSkills(repo: CodingRepo): Promise<RepoSkills> {
    const none = (note: string): RepoSkills => ({ note, skills: {}, descriptions: {} });
    if (!repo.skillsDir) return none("no skills folder (`skillsDir` in repos.yaml)");
    const git = this.#o.repoGit;
    if (!git) return none("its skills can't be read here");
    let commit: string | undefined;
    try {
      const c = await git.resolve(repo.gitDir, `refs/remotes/origin/${repo.defaultBranch}`);
      commit = c && /^[0-9a-f]{40}$/.test(c) ? c : undefined;
    } catch {}
    if (!commit) return none("its clone isn't fetched yet");
    const key = `repo:${repo.id}@${commit}:${repo.skillsDir}`;
    try {
      const dir = repo.skillsDir.replace(/\/+$/, "");
      const entries = (await git.lsTree(repo.gitDir, commit, [dir])).filter((e) =>
        e.path.startsWith(`${dir}/`),
      );
      const rel = (p: string) => p.slice(dir.length + 1);
      const skills = findSkills(entries.filter((e) => e.mode !== "120000").map((e) => rel(e.path))).skills;
      let descriptions = this.#described.get(key);
      if (!descriptions) {
        descriptions = {};
        const want = new Map<string, string>();
        for (const [name, folder] of Object.entries(skills).slice(0, 300)) {
          const e = entries.find((x) => x.path === `${dir}/${folder}/SKILL.md` && x.mode !== "120000");
          if (e) want.set(name, e.sha);
        }
        const blobs = await git.blobs(repo.gitDir, [...new Set(want.values())]);
        for (const [name, sha] of want) {
          const d = skillDescription(blobs.get(sha)?.toString("utf8"));
          if (d) descriptions[name] = d;
        }
        this.#described.set(key, descriptions);
      }
      return { commit, skills, descriptions };
    } catch (err) {
      return { ...none(`its skills couldn't be read (${(err as Error).message.slice(0, 120)})`), commit };
    }
  }

  // ─── enable, disable ───────────────────────────────────────────────────────

  enable(kind: string, skill: string, by: string): Promise<Reply> {
    return this.#write("add", kind, skill, by);
  }

  disable(kind: string, skill: string, by: string): Promise<Reply> {
    return this.#write("remove", kind, skill, by);
  }

  #write(op: "add" | "remove", rawKind: string, raw: string, by: string): Promise<Reply> {
    const run = async (): Promise<Reply> => {
      const c = await this.#check(op, rawKind, raw);
      if ("refusal" in c) {
        this.#o.audit.write({
          actor: by,
          kind: `skills.${op === "add" ? "enable" : "disable"}`,
          decision: "refused",
          reason: c.refusal.slice(0, 300),
          refs: { kind: rawKind.slice(0, 80), entry: raw.slice(0, 120) },
        });
        return { ok: false, changed: false, text: c.refusal };
      }
      if ("noop" in c) return { ok: true, changed: false, text: c.noop };
      const g = c.go;
      return this.#commit(op, g.kind, g.entry, g.list, g.lock, by, g.where);
    };
    return this.#o.exclusive ? this.#o.exclusive(run) : run();
  }

  /**
   * What `enable` or `disable` would do, read-only and unaudited (the caller decides what a refusal means):
   * the lock entry and where it comes from, `noop` when nothing would change, or why not.
   */
  async preview(op: "enable" | "disable", rawKind: string, raw: string): Promise<Preview> {
    const c = await this.#check(op === "enable" ? "add" : "remove", rawKind, raw);
    if ("refusal" in c) return { ok: false, text: c.refusal };
    if ("noop" in c) return { ok: true, noop: true, entry: c.entry, text: c.noop };
    const { kind, entry, lock } = c.go;
    // A disable names a lock entry: where it reads from now, when it still resolves to itself.
    let where = c.go.where;
    if (where === undefined) {
      const r = await this.#resolve(kind, entry, lock).catch(() => undefined);
      if (r && !("refusal" in r) && r.entry === entry) where = r.where;
    }
    const ref = parseSkillEntry(entry);
    const content =
      where?.from === "repo" ? await this.#folderContent(where).catch(() => undefined) : undefined;
    const at = placeOf(where, entry, ref, kind, lock, content);
    const description = where ? await this.#describe(where, ref.name) : undefined;
    return { ok: true, noop: false, kind, entry, ...at, ...(description ? { description } : {}) };
  }

  /**
   * A repo's own skill's folder, by content: its files' modes, blob IDs and paths at the read commit, hashed.
   * A fetch that leaves the folder alone keeps it; a change to the skill changes it.
   */
  async #folderContent(where: Extract<Where, { from: "repo" }>): Promise<string | undefined> {
    const git = this.#o.repoGit;
    if (!git) return undefined;
    const dir = [(where.repo.skillsDir ?? "").replace(/\/+$/, ""), where.folder]
      .filter((x) => x !== "")
      .join("/");
    const lines = (await git.lsTree(where.repo.gitDir, where.commit, [dir]))
      .filter((e) => e.path.startsWith(`${dir}/`))
      .map((e) => `${e.mode} ${e.sha} ${e.path.slice(dir.length + 1)}`)
      .sort();
    return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
  }

  /** The description of the skill exactly where it resolved: its own SKILL.md, never another of its name. */
  async #describe(where: Where, name: string): Promise<string | undefined> {
    if (where.from !== "repo") return skillDescription(readText(where.file), PREVIEW_DESCRIPTION_CHARS);
    return (await this.#repoSkills(where.repo)).descriptions[name];
  }

  /** The checks `enable` and `disable` make before writing: the kind, the name, what's on now. */
  async #check(op: "add" | "remove", rawKind: string, raw: string): Promise<Checked> {
    const lock = this.#o.lock.current();
    const k = this.#kind(rawKind, lock, op);
    if ("refusal" in k) return { refusal: k.refusal };
    const kind = k.kind;
    if (!SKILL_ENTRY.test(raw))
      return {
        refusal: `\`${raw.slice(0, 80)}\` isn't a skill name: \`<source>:<skill>\` (a pinned source's), or a bare name (a pack's, or the repo's own for coding sessions).`,
      };
    const packNames = this.#o.packSkills().map((p) => p.name);
    const list = skillsFor(lock, kind, packNames);
    const who = kind === "owner" ? "owner sessions" : `${kind} sessions`;
    if (op === "remove") {
      const ref = parseSkillEntry(raw);
      const entry =
        list.find((e) => e === raw) ??
        (ref.source === undefined ? list.find((e) => parseSkillEntry(e).name === ref.name) : undefined);
      if (!entry) return { noop: `\`${raw}\` is already off for ${who}: nothing changed.`, entry: raw };
      return { go: { kind, entry, list, lock, where: undefined } };
    }
    const r = await this.#resolve(kind, raw, lock);
    if ("refusal" in r) return { refusal: r.refusal };
    if (list.includes(r.entry))
      return { noop: `\`${r.entry}\` is already on for ${who}: nothing changed.`, entry: r.entry };
    const name = parseSkillEntry(r.entry).name;
    const clash = list.find((e) => parseSkillEntry(e).name === name);
    if (clash)
      return {
        refusal: `${kind === "owner" ? "Owner" : kind} sessions already have a skill named ${name} (\`${clash}\`): two skills of one name can't both load. \`/fushi skills disable ${kind} ${clash}\` first.`,
      };
    if (list.length >= 200)
      return {
        refusal: `${kind === "owner" ? "Owner" : kind} sessions have 200 skills already, the most the lock holds.`,
      };
    return { go: { kind, entry: r.entry, list, lock, where: r.where } };
  }

  #commit(
    op: "add" | "remove",
    kind: SkillKind,
    entry: string,
    list: readonly string[],
    lock: Lock,
    by: string,
    where: Where | undefined,
  ): Reply {
    const verb = op === "add" ? "enable" : "disable";
    const ref = parseSkillEntry(entry);
    const commit =
      where?.from === "source" || where?.from === "repo"
        ? where.commit
        : ref.source
          ? lock.pins.get(ref.source)
          : undefined;
    const source =
      ref.source ?? (kind === "owner" ? undefined : `${REPO_PLUGIN}:${kind.slice("coding/".length)}`);
    let r: { changed: boolean; backup?: string };
    try {
      r = writeSkillEntry(this.#o.lockFile, kind, op, entry, list, this.#now());
    } catch (err) {
      const why = err instanceof ConfigWriteRefused ? err.message : (err as Error).message;
      this.#o.audit.write({
        actor: by,
        kind: `skills.${verb}`,
        decision: "refused",
        reason: why.slice(0, 300),
        refs: { kind, entry },
      });
      return {
        ok: false,
        changed: false,
        text: `Not written: ${why.slice(0, 300)}. lock.yaml stays as it was.`,
      };
    }
    if (!r.changed)
      return {
        ok: true,
        changed: false,
        text: `\`${entry}\` is already ${op === "add" ? "on" : "off"} for ${kind}: nothing changed.`,
      };
    this.#o.audit.write({
      actor: by,
      kind: `skills.${verb}`,
      decision: "written",
      refs: {
        kind,
        entry,
        source: source ?? null,
        ...(where?.from === "pack" ? { pack: where.pack } : {}),
        commit: commit ?? null,
        ...(r.backup ? { backup: posix.basename(r.backup) } : {}),
      },
    });
    this.#o.lock.current();
    this.#o.changed?.();
    const from =
      where?.from === "source"
        ? ` (${where.id} at ${short(where.commit)}, ${where.folder})`
        : where?.from === "pack"
          ? ` (pack ${where.pack})`
          : where?.from === "repo"
            ? ` (${where.repo.id}'s own, read at each session's base commit)`
            : "";
    const first = lock.missing
      ? " lock.yaml didn't exist, so it now lists the owner's skills one by one: a new pack's skill needs enabling too."
      : "";
    const running =
      kind === "owner"
        ? "conversations running now keep the skills they started with: `/fushi new` in our DM starts one with the new set."
        : `coding sessions running on ${kind.slice("coding/".length)} keep theirs.`;
    return {
      ok: true,
      changed: true,
      text: `${op === "add" ? "Enabled" : "Disabled"} \`${entry}\` for ${kind === "owner" ? "owner" : kind} sessions${from}. New ones ${op === "add" ? "get it" : "go without it"}; ${running}${first}`,
    };
  }

  /** The kind a command names; `group`, an unknown kind or repo refused. Disable takes any kind the lock lists. */
  #kind(raw: string, lock: Lock, op: "add" | "remove"): { kind: SkillKind } | { refusal: string } {
    const repos = this.#o.repos().map((r) => r.id);
    const kinds = ["owner", ...repos.map((r) => `coding/${r}`)];
    if (raw === "group")
      return { refusal: "Group sessions never get skills: typed tools are their only power." };
    if (raw === "owner") return { kind: "owner" };
    const m = KIND.exec(raw);
    if (m) {
      const id = m[1] as string;
      if (repos.includes(id)) return { kind: `coding/${id}` };
      if (op === "remove" && raw in lock.skills) return { kind: raw as SkillKind };
      return {
        refusal: `No coding repo \`${id.slice(0, 64)}\`: ${repos.length > 0 ? `repos.yaml's coding repos are ${repos.join(", ")}` : "repos.yaml has no repo with `allow: code`"}.`,
      };
    }
    return {
      refusal: `\`${raw.slice(0, 64)}\` isn't a session kind: ${kinds.join(", ")}.`,
    };
  }

  /** What `raw` names for `kind` (or, without one, anywhere), as a lock entry; a refusal says why not. */
  async #resolve(
    kind: SkillKind | undefined,
    raw: string,
    lock: Lock,
  ): Promise<{ entry: string; where: Where } | { refusal: string }> {
    const ref = parseSkillEntry(raw);
    const avail = (s?: string) => `\`/fushi skills available${s ? ` ${s}` : ""}\` lists them`;
    if (ref.source !== undefined) {
      const configured = this.#o.configured().includes(ref.source);
      const commit = lock.pins.get(ref.source);
      if (!configured && !commit)
        return {
          refusal: `No skills source \`${ref.source}\`: config.yaml's \`skills.sources\` doesn't list it.`,
        };
      if (!commit)
        return {
          refusal: `\`${ref.source}\` isn't pinned yet: pin a commit first (its update card, or \`/fushi skills check ${ref.source}\` for one).`,
        };
      const snap = this.#o.snapshot(ref.source, commit);
      if (!snap)
        return {
          refusal: `${ref.source}'s snapshot at ${short(commit)} isn't written yet (fushid writes it at start); try again shortly.`,
        };
      if (snap.duplicates.includes(ref.name))
        return {
          refusal: `${ref.source} has two folders named ${ref.name} at ${short(commit)}, so neither loads.`,
        };
      const folder = snap.skills[ref.name];
      if (folder === undefined)
        return {
          refusal: `No skill ${ref.name} in ${ref.source} at its pinned commit ${short(commit)}: ${avail(ref.source)}.`,
        };
      return {
        entry: raw,
        where: {
          from: "source",
          id: ref.source,
          commit,
          folder,
          file: join(snap.tree, folder, "SKILL.md"),
        },
      };
    }
    // A bare name: a pack's (owner) or the repo's own (coding), as the lock reads it.
    const coding = kind?.startsWith("coding/") ? kind.slice("coding/".length) : undefined;
    const packs = this.#o.packSkills().filter((p) => p.name === ref.name);
    const repos = this.#o
      .repos()
      .filter((r) => (coding === undefined ? kind === undefined : r.id === coding));
    const repoHits: Array<{ repo: CodingRepo; commit: string; folder: string }> = [];
    const repoNotes: string[] = [];
    for (const repo of repos) {
      const rs = await this.#repoSkills(repo);
      const folder = rs.skills[ref.name];
      if (folder !== undefined && rs.commit) repoHits.push({ repo, commit: rs.commit, folder });
      else if (rs.note && coding !== undefined) repoNotes.push(`${repo.id}: ${rs.note}`);
    }
    const own = kind === "owner" ? packs[0] : undefined;
    if (own)
      return {
        entry: ref.name,
        where: { from: "pack", pack: own.pack, dir: own.dir, file: join(own.dir, "SKILL.md") },
      };
    const hit = coding !== undefined ? repoHits[0] : undefined;
    if (hit) return { entry: ref.name, where: { from: "repo", ...hit } };
    const sources = this.#sourceIds(lock).flatMap((id) => {
      const commit = lock.pins.get(id);
      const snap = commit ? this.#o.snapshot(id, commit) : undefined;
      const folder = snap?.skills[ref.name];
      return commit && snap && folder !== undefined
        ? [{ id, commit, folder, file: join(snap.tree, folder, "SKILL.md") }]
        : [];
    });
    if (kind === undefined) {
      // `show` without a kind: any place that has it.
      const all = [
        ...packs.map((p) => ({
          label: `pack ${p.pack}`,
          where: { from: "pack" as const, pack: p.pack, dir: p.dir, file: join(p.dir, "SKILL.md") },
        })),
        ...sources.map((s) => ({ label: `${s.id}:${ref.name}`, where: { from: "source" as const, ...s } })),
        ...repoHits.map((h) => ({ label: `${h.repo.id}'s own`, where: { from: "repo" as const, ...h } })),
      ];
      const one = all[0];
      if (all.length === 1 && one)
        return {
          entry: one.where.from === "source" ? `${one.where.id}:${ref.name}` : ref.name,
          where: one.where,
        };
      if (all.length > 1)
        return {
          refusal: `\`${ref.name}\` is in more than one place (${all.map((a) => a.label).join(", ")}): name a source (\`<source>:${ref.name}\`).`,
        };
      return {
        refusal: `No skill ${ref.name} in the loaded packs, the pinned sources or the coding repos: ${avail()}.`,
      };
    }
    const src = sources[0];
    if (sources.length === 1 && src)
      return {
        entry: `${src.id}:${ref.name}`,
        where: { from: "source", ...src },
      };
    if (sources.length > 1)
      return {
        refusal: `\`${ref.name}\` is in more than one source (${sources.map((s) => `${s.id}:${ref.name}`).join(", ")}): say which.`,
      };
    const where =
      coding === undefined
        ? "the loaded packs or the pinned sources"
        : `${coding}'s own skills${repoNotes.length > 0 ? ` (${repoNotes.join("; ")})` : ""} or the pinned sources`;
    return { refusal: `No skill ${ref.name} in ${where}: ${avail()}.` };
  }

  // ─── show ──────────────────────────────────────────────────────────────────

  /** `show <skill>`: its SKILL.md where the lock would read it, capped, read-only; enables nothing. */
  async show(raw: string): Promise<ShowResult> {
    if (!SKILL_ENTRY.test(raw))
      return {
        ok: false,
        text: `\`${raw.slice(0, 80)}\` isn't a skill name: \`<source>:<skill>\` or a bare name.`,
      };
    const lock = this.#o.lock.current();
    const r = await this.#resolve(undefined, raw, lock);
    if ("refusal" in r) return { ok: false, text: r.refusal };
    const w = r.where;
    let text: string | undefined;
    let path: string;
    let at: string;
    if (w.from === "repo") {
      const git = this.#o.repoGit;
      const file = `${(w.repo.skillsDir ?? "").replace(/\/+$/, "")}/${w.folder}/SKILL.md`;
      path = `git --git-dir ${w.repo.gitDir} show ${short(w.commit)}:${file}`;
      at = `${w.repo.id}'s own at ${short(w.commit)} (${file})`;
      try {
        const e = (await git?.lsTree(w.repo.gitDir, w.commit, [file]))?.find((x) => x.path === file);
        if (e && e.mode !== "120000")
          text = (await git?.blobs(w.repo.gitDir, [e.sha]))?.get(e.sha)?.toString("utf8");
      } catch {}
    } else {
      path = w.file;
      text = readText(w.file);
      at = w.from === "source" ? `${w.id} at ${short(w.commit)} (${w.folder}/SKILL.md)` : `pack ${w.pack}`;
    }
    if (text === undefined) return { ok: false, text: `${r.entry}'s SKILL.md couldn't be read (${path}).` };
    const kinds = ["owner", ...this.#o.repos().map((x) => `coding/${x.id}`)];
    const packNames = this.#o.packSkills().map((p) => p.name);
    const on = kinds.filter((k) => skillsFor(lock, k as SkillKind, packNames).includes(r.entry));
    const cut = capText(text, SHOW_MAX_CHARS);
    return {
      ok: true,
      entry: r.entry,
      at,
      on,
      path,
      text: cut.text,
      chars: text.length,
      truncated: cut.truncated,
    };
  }
}

export type ShowResult =
  | { ok: false; text: string }
  | {
      ok: true;
      entry: string;
      /** Where it was read: `team at 3f9c2e1a0b4d (skills/alpha/SKILL.md)`. */
      at: string;
      /** The kinds it is on for. */
      on: string[];
      /** Where to read all of it: the snapshot's file, or the git command for a repo's own. */
      path: string;
      /** The SKILL.md, at most SHOW_MAX_CHARS (cut at a line end). */
      text: string;
      /** The whole file's length. */
      chars: number;
      truncated: boolean;
    };

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** A SKILL.md's front matter `description`, on one line, cut short; undefined when it has none. */
export function skillDescription(text: string | undefined, max = DESCRIPTION_CHARS): string | undefined {
  if (!text) return undefined;
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return undefined;
  let d: unknown;
  try {
    d = (parse(m[1] as string) as { description?: unknown } | null)?.description;
  } catch {
    d = /^description:\s*["']?(.*?)["']?\s*$/m.exec(m[1] as string)?.[1];
  }
  if (typeof d !== "string") return undefined;
  const one = d.replace(/\s+/g, " ").trim();
  if (one === "") return undefined;
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/** `text` cut to at most `max` characters at a line end. */
function capText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const head = text.slice(0, max);
  const nl = head.lastIndexOf("\n");
  return { text: nl > max / 2 ? head.slice(0, nl) : head, truncated: true };
}

// ─── the lines ───────────────────────────────────────────────────────────────

/** The catalogue as chat lines (the terminal strips the bold). */
export function catalogueLines(c: Catalogue): string[] {
  const lines: string[] = [];
  for (const g of c.groups) {
    const on = g.skills.filter((s) => s.on.length > 0).length;
    const count = `${g.skills.length} skill${g.skills.length === 1 ? "" : "s"}, ${on} on`;
    const title =
      g.from === "source"
        ? `**${g.id}**${g.commit ? ` at ${short(g.commit)}` : ""}`
        : g.from === "packs"
          ? "**Packs** (owner sessions)"
          : `**${g.id}'s own skills** (coding/${g.id})${g.commit ? ` at ${short(g.commit)}` : ""}`;
    lines.push(g.note ? `${title}: ${g.note}` : `${title}: ${count}`);
    for (const s of g.skills) {
      const state = s.on.length > 0 ? `on: ${s.on.join(", ")}` : "off";
      lines.push(`- ${s.entry} · ${state}${s.description ? ` · ${s.description}` : ""}`);
    }
  }
  lines.push(
    `Turn one on: \`/fushi skills enable <kind> <skill>\` (kinds: ${c.kinds.join(", ")}). Read one first: \`/fushi skills show <skill>\`.`,
  );
  return lines;
}

/** `show`'s reply as chat lines: where it was read, what it's on for, the file (capped) and where the rest is. */
export function showLines(r: Extract<ShowResult, { ok: true }>): string[] {
  const fence = r.text.includes("```") ? "~~~~" : "```";
  return [
    `\`${r.entry}\` · ${r.at} · ${r.on.length > 0 ? `on: ${r.on.join(", ")}` : "off"} (read-only: showing it enables nothing)`,
    fence,
    r.text.replace(/\n+$/, ""),
    fence,
    ...(r.truncated
      ? [`Cut at ${r.text.length} of ${r.chars} characters. The whole file: ${r.path}`]
      : [`The file: ${r.path}`]),
  ];
}

/**
 * The console's `skills.available|show|enable|disable` over a manager (the `fushi skills …` commands):
 * the same lines the DM gets. `watching`: a source's watched paths as one line (SkillSources `watching`).
 */
export function skillsConsole(m: SkillManager, watching?: (source: string) => Promise<string | undefined>) {
  return {
    available: async (source: string | undefined) => {
      const r = await m.available(source);
      const w = source && r.ok ? await watching?.(source) : undefined;
      return {
        ok: r.ok,
        kinds: r.catalogue.kinds,
        groups: r.catalogue.groups,
        lines: r.ok ? [...catalogueLines(r.catalogue), ...(w ? [w] : [])] : [r.text ?? ""],
      };
    },
    show: async (skill: string) => {
      const r = await m.show(skill);
      return r.ok ? { ...r, lines: showLines(r) } : { ok: false, text: r.text, lines: [r.text] };
    },
    enable: (kind: string, skill: string, by: string) => m.enable(kind, skill, by),
    disable: (kind: string, skill: string, by: string) => m.disable(kind, skill, by),
  };
}
