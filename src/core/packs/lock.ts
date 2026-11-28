// The lock (skills and packs): `personas/<persona>/lock.yaml`, the owner-reviewed selection. Only fushid
// writes it, and only on an owner decision (a Pin, `/fushi skills pin`); it is on the floor (no session can
// write it). Read live like the ACL: a changed stamp is re-read at the next use; a file that doesn't parse
// keeps the last good lock in force and the owner is told once.
//
//   sources:                       the pinned commit of each source in the persona config's `skills.sources`
//     team_skills: {commit: 3f9c…}
//   skills:                        an explicit list per session kind, never "all"
//     owner: [knowledge, team_skills:querying-metrics]        bare: a pack's skill; `<source>:<skill>`
//     coding/<repoId>: [lint, team_skills:commit]             bare: the repo's own skill at the base commit
//     group: []                                                always empty: skills grant no power
//
// A missing file is the default lock: no sources, the owner gets the loaded packs' skills, nothing else.
// The owner's `/fushi skills enable|disable` (./manage.ts) edit one kind's list in place: a backup of the file
// beside it first (`lock.yaml.pre-skills-<time>.bak`, the newest ten kept), comments and order kept.
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isScalar, isSeq } from "yaml";
import { z } from "zod";
import { parseFile, stampOf } from "../config/load.ts";
import { REPO_ID, SOURCE_ID } from "../config/schema.ts";
import { ConfigWriteRefused, editYamlFile } from "../config/write.ts";
import { REPO_PLUGIN } from "./sources.ts";

const COMMIT = /^[0-9a-f]{40}$/;
/** `<skill>` or `<source>:<skill>`. */
export const SKILL_ENTRY = /^(?:([a-z][a-z0-9_-]{0,47}):)?([a-z0-9][a-z0-9_-]{0,63})$/;
const KIND = /^(?:owner|group|coding\/(.+))$/;

export const LockFile = z
  .object({
    sources: z
      .record(
        z
          .string()
          .regex(SOURCE_ID, "a source id")
          .refine((s) => s !== REPO_PLUGIN, `\`${REPO_PLUGIN}\` is reserved`),
        z.object({ commit: z.string().regex(COMMIT, "a full commit hash (40 hex characters)") }).strict(),
      )
      .default({}),
    skills: z
      .record(
        z.string().refine((k) => {
          const m = KIND.exec(k);
          return m !== null && (m[1] === undefined || REPO_ID.test(m[1]));
        }, "a session kind: owner, group or coding/<repo id>"),
        z
          .array(z.string().regex(SKILL_ENTRY, "a skill: <name> or <source>:<name>"))
          .max(200)
          .refine((l) => new Set(l).size === l.length, "skills must be unique"),
      )
      .default({}),
  })
  .strict()
  .superRefine((lock, ctx) => {
    for (const [kind, list] of Object.entries(lock.skills)) {
      if (kind === "group" && list.length > 0)
        ctx.addIssue({
          code: "custom",
          path: ["skills", "group"],
          message: "group sessions get no skills (typed tools are their only power)",
        });
      list.forEach((entry, i) => {
        const source = SKILL_ENTRY.exec(entry)?.[1];
        if (source !== undefined && !(source in lock.sources))
          ctx.addIssue({
            code: "custom",
            path: ["skills", kind, i],
            message: `source \`${source}\` has no pin under sources`,
          });
      });
      // One name per kind: `a:x` and `b:x` would both be offered to the model as skills called x.
      const names = list.map((e) => SKILL_ENTRY.exec(e)?.[2]);
      const dup = names.find((n, i) => names.indexOf(n) !== i);
      if (dup) ctx.addIssue({ code: "custom", path: ["skills", kind], message: `two skills named ${dup}` });
    }
  });
export type LockFile = z.infer<typeof LockFile>;

/** A session kind's key in the lock. */
export type SkillKind = "owner" | "group" | `coding/${string}`;

export interface SkillRef {
  /** Undefined: a pack's skill (owner) or the repo's own (coding). */
  source?: string;
  name: string;
}

export function parseSkillEntry(entry: string): SkillRef {
  const m = SKILL_ENTRY.exec(entry);
  if (!m?.[2]) throw new Error(`not a skill entry: ${entry}`);
  return m[1] ? { source: m[1], name: m[2] } : { name: m[2] };
}

export interface Lock {
  /** Source id → pinned commit. */
  pins: ReadonlyMap<string, string>;
  /** The lock's own lists; a kind it doesn't name falls back to `defaults`. */
  skills: Readonly<Record<string, readonly string[]>>;
  /** True when no lock file exists (the default lock). */
  missing: boolean;
  /** The file's stamp when read. */
  stamp: string;
}

/** The skills a kind gets: the lock's list, else the default (owner: the packs' skills; others none). */
export function skillsFor(lock: Lock, kind: SkillKind, packSkills: readonly string[]): string[] {
  if (kind === "group") return [];
  const listed = lock.skills[kind];
  if (listed) return [...listed];
  return kind === "owner" && lock.missing ? [...packSkills] : [];
}

export function readLock(file: string): Lock {
  const stamp = stampOf(file);
  const parsed = parseFile(file, LockFile, false);
  if (!parsed) return { pins: new Map(), skills: {}, missing: true, stamp };
  return {
    pins: new Map(Object.entries(parsed.sources).map(([id, s]) => [id, s.commit])),
    skills: parsed.skills,
    missing: false,
    stamp,
  };
}

export interface LockSourceOptions {
  file: string;
  /** A changed file that doesn't parse: the last good lock stays (told once per bad file). */
  onInvalid?: (message: string) => void;
  /** A good lock replaced the one in force. */
  onChange?: (lock: Lock, before: Lock) => void;
}

/** The lock in force, re-read when the file's stamp changes; the last good one kept on a bad file. */
export class LockSource {
  readonly #o: LockSourceOptions;
  #lock: Lock;
  #badStamp: string | undefined;
  #invalid: string | undefined;

  constructor(o: LockSourceOptions) {
    this.#o = o;
    try {
      this.#lock = readLock(o.file);
    } catch (err) {
      this.#lock = { pins: new Map(), skills: {}, missing: false, stamp: stampOf(o.file) };
      this.#badStamp = this.#lock.stamp;
      this.#invalid = (err as Error).message.slice(0, 500);
      o.onInvalid?.(this.#invalid);
    }
  }

  current(): Lock {
    const stamp = stampOf(this.#o.file);
    if (stamp === this.#lock.stamp || stamp === this.#badStamp) return this.#lock;
    try {
      const next = readLock(this.#o.file);
      const before = this.#lock;
      this.#lock = next;
      this.#badStamp = undefined;
      this.#invalid = undefined;
      this.#o.onChange?.(next, before);
    } catch (err) {
      this.#badStamp = stamp;
      this.#invalid = (err as Error).message.slice(0, 500);
      this.#o.onInvalid?.(this.#invalid);
    }
    return this.#lock;
  }

  /** Why the file on disk isn't the lock in force; undefined when it is. */
  invalid(): string | undefined {
    this.current();
    return this.#invalid;
  }
}

/** Sets a source's pin in the lock file (fushid only, on the owner's decision); atomic, comments kept. */
export function writePin(
  file: string,
  source: string,
  commit: string,
): { changed: boolean; before?: string } {
  if (!COMMIT.test(commit)) throw new ConfigWriteRefused("not a full commit hash");
  let before: string | undefined;
  const r = editYamlFile(file, LockFile, (doc, cur) => {
    before = cur?.sources[source]?.commit;
    if (before === commit) return false;
    doc.setIn(["sources", source, "commit"], commit);
    return true;
  });
  return { changed: r.changed, ...(before ? { before } : {}) };
}

/** Lock backups kept beside the file. */
const KEEP_BACKUPS = 10;

/** `lock.yaml.pre-skills-20261128T101500Z.bak`, beside the file. */
export function lockBackupName(file: string, now: Date): string {
  const ts = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `${file}.pre-skills-${ts}.bak`;
}

/** Writes `text` (the file as read) as a backup beside it, never over another; the oldest beyond ten go. */
function writeBackup(file: string, text: string, mode: number, now: Date): string {
  let backup = lockBackupName(file, now);
  for (let i = 1; exists(backup); i++) backup = lockBackupName(file, now).replace(/\.bak$/, `-${i}.bak`);
  writeFileSync(backup, text, { flag: "wx", mode });
  const prefix = `${basename(file)}.pre-skills-`;
  try {
    const old = readdirSync(dirname(file))
      .filter((n) => n.startsWith(prefix) && n.endsWith(".bak"))
      .sort()
      .reverse()
      .slice(KEEP_BACKUPS);
    for (const n of old) unlinkSync(join(dirname(file), n));
  } catch {}
  return backup;
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds or removes one entry of a kind's list in the lock file (fushid only, on the owner's command): a
 * backup of the file as it was beside it, the YAML edited in place (comments and order kept), checked
 * against the lock's schema, written atomically. `effective` is the kind's list in force: a kind the file
 * doesn't name yet (the default lock's owner list) is written out whole. Nothing is written, and no backup
 * kept, when the list already says so. Throws ConfigWriteRefused, naming the problem.
 */
export function writeSkillEntry(
  file: string,
  kind: SkillKind,
  op: "add" | "remove",
  entry: string,
  effective: readonly string[],
  now: Date,
): { changed: boolean; backup?: string } {
  if (kind === "group") throw new ConfigWriteRefused("group sessions get no skills");
  if (!SKILL_ENTRY.test(entry)) throw new ConfigWriteRefused(`not a skill entry: ${entry.slice(0, 80)}`);
  let text: string | undefined;
  let mode = 0o600;
  try {
    text = readFileSync(file, "utf8");
    mode = statSync(file).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const backup = text === undefined ? undefined : writeBackup(file, text, mode, now);
  const drop = () => {
    if (backup)
      try {
        unlinkSync(backup);
      } catch {}
  };
  try {
    const r = editYamlFile(file, LockFile, (doc) => {
      const seq = doc.getIn(["skills", kind], true);
      if (isSeq(seq)) {
        const i = seq.items.findIndex((it) => (isScalar(it) ? it.value : it) === entry);
        if (op === "add") {
          if (i >= 0) return false;
          seq.add(doc.createNode(entry));
        } else {
          if (i < 0) return false;
          seq.items.splice(i, 1);
        }
        return true;
      }
      if (seq !== undefined && seq !== null)
        throw new ConfigWriteRefused(`skills.${kind} in lock.yaml isn't a list: fix it first`);
      const next =
        op === "add"
          ? [...effective.filter((e) => e !== entry), entry]
          : effective.filter((e) => e !== entry);
      if (next.length === effective.length && next.every((e, i) => e === effective[i])) return false;
      doc.setIn(["skills", kind], doc.createNode(next));
      return true;
    });
    if (!r.changed) drop();
    return { changed: r.changed, ...(r.changed && backup ? { backup } : {}) };
  } catch (err) {
    drop();
    throw err;
  }
}
