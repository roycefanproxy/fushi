// Source snapshots (skills and packs, owner decisions 2026-11-14): a source (the team's skills repo, a
// repo's own skills folder at a coding session's base commit) materialised at one commit into an immutable
// folder fushid owns:
//
//   ~/.fushi/sources/<id>@<commit>/             a pinned source (persona config `skills.sources`)
//   ~/.fushi/sources/repos/<repo>@<commit>/     a repo's `skillsDir` and its root CLAUDE.md / AGENTS.md
//     .claude-plugin/plugin.json                fushid's: the Agent SDK loads the snapshot as a local plugin,
//                                               listing each skill folder (no agents, commands or hooks)
//     tree/                                     the commit's files under the source's path, from git objects
//     snapshot.json                             what fushid found: skills, files, the content hash
//
// Whole subtrees, never single skill folders: helper scripts walk up to shared `lib/`. Written from git
// objects only (never a working checkout), to a temp folder, made read-only, then renamed into place; a
// symlink that leaves the tree, a `.git` path or an oversized tree refuses the snapshot. The folder is on the
// floor (write-denied in every session's sandbox). Old snapshots are kept: a rollback is a lock edit.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize, posix } from "node:path";
import { GitError, MAX_SNAPSHOT_BYTES, type SourceGit, type TreeEntry } from "./git.ts";

/** A skill's folder name, as the Agent SDK names it (`<plugin>:<folder>`). */
export const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** The plugin name every repo snapshot loads as: coding sessions name the repo's skills `repo:<skill>`. */
export const REPO_PLUGIN = "repo";
const MAX_FILES = 20_000;
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
const MAX_INSTRUCTIONS_BYTES = 64 * 1024;

export interface SnapshotInfo {
  /** The source id (or `repo:<repoId>` for a repo snapshot). */
  id: string;
  /** The plugin name the SDK loads the snapshot as. */
  plugin: string;
  commit: string;
  /** The snapshot folder: the plugin root. */
  dir: string;
  /** `dir/tree`: what `{source:<id>}` resolves to. */
  tree: string;
  /** Skill name → its folder, relative to `tree`. */
  skills: Record<string, string>;
  /** Skill names found in more than one folder: none of them loads. */
  duplicates: string[];
  /** SKILL.md folders whose name isn't a skill name. */
  invalid: string[];
  files: number;
  /** sha256 over every file's path, mode and content (links: their target), sorted by path. */
  hash: string;
  /** A repo snapshot's root instruction files, in order (their text is `instructions.md`). */
  instructions?: string[];
}

export class SnapshotRefused extends Error {
  override name = "SnapshotRefused";
}

export function sourceSnapshotDir(sourcesDir: string, id: string, commit: string): string {
  return join(sourcesDir, `${id}@${commit}`);
}

/**
 * A pinned source snapshot's folder name (`sourceSnapshotDir`: a source ID, `@`, a commit) as a Seatbelt
 * profile regex, for the manifest runner's read allow (src/core/manifests/run.ts `homeReadDeny`): it matches
 * no `.mirrors` and no `repos/` folder. No bounded repeats: Seatbelt's regexes don't take them.
 */
export const SNAPSHOT_NAME_SBPL = "[a-z][a-z0-9_-]*@[0-9a-f]+";

export function repoSnapshotDir(sourcesDir: string, repoId: string, commit: string): string {
  return join(sourcesDir, "repos", `${repoId}@${commit}`);
}

export function mirrorDir(sourcesDir: string, id: string): string {
  return join(sourcesDir, ".mirrors", `${id}.git`);
}

/** The snapshot's recorded info, or undefined when it isn't there (or isn't whole). */
export function readSnapshot(dir: string): SnapshotInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as Omit<
      SnapshotInfo,
      "dir" | "tree"
    >;
    return { ...info, dir, tree: join(dir, "tree") };
  } catch {
    return undefined;
  }
}

/** Recomputes the content hash of a snapshot's tree; false when it differs from the recorded one. */
export function verifySnapshot(info: SnapshotInfo): boolean {
  try {
    return hashTree(info.tree) === info.hash;
  } catch {
    return false;
  }
}

export interface MaterialiseOptions {
  git: SourceGit;
  /** The git folder the commit lives in: fushid's mirror, or a registered repo's `.git`. */
  gitDir: string;
  /** Where the snapshot goes (its final folder). */
  dir: string;
  id: string;
  plugin: string;
  commit: string;
  /** Only this folder of the commit (repo-relative); the whole tree when omitted. */
  path?: string;
  /** False: no files at all (a repo without a skills folder: its instructions only). */
  tree?: boolean;
  /** Also read the commit's root CLAUDE.md / AGENTS.md into `instructions.md` (repo snapshots). */
  instructions?: boolean;
}

/** The snapshot at `o.dir`, written first when missing. Throws SnapshotRefused or GitError. */
export async function materialise(o: MaterialiseOptions): Promise<SnapshotInfo> {
  const have = readSnapshot(o.dir);
  if (have && have.commit === o.commit) return have;
  if (!/^[0-9a-f]{40}$/.test(o.commit)) throw new SnapshotRefused(`not a full commit hash: ${o.commit}`);
  const prefix = o.path ? `${o.path.replace(/\/+$/, "")}/` : "";
  const entries =
    o.tree === false
      ? []
      : (await o.git.lsTree(o.gitDir, o.commit, o.path ? [o.path] : undefined)).filter((e) =>
          prefix === "" ? true : e.path.startsWith(prefix),
        );
  if (entries.length > MAX_FILES) throw new SnapshotRefused(`more than ${MAX_FILES} files`);
  const rel = (e: TreeEntry) => e.path.slice(prefix.length);
  for (const e of entries) checkPath(rel(e));
  const files = entries.filter((e) => e.type === "blob");
  const blobs = await o.git.blobs(o.gitDir, [...new Set(files.map((e) => e.sha))]);
  let total = 0;
  for (const b of blobs.values()) total += b.length;
  if (total > MAX_SNAPSHOT_BYTES) throw new SnapshotRefused(`more than ${MAX_SNAPSHOT_BYTES} bytes`);

  let instructions: { names: string[]; text: string } | undefined;
  if (o.instructions) instructions = await readInstructions(o.git, o.gitDir, o.commit);

  mkdirSync(dirname(o.dir), { recursive: true });
  const tmp = join(dirname(o.dir), `.tmp-${randomBytes(6).toString("hex")}`);
  const tree = join(tmp, "tree");
  try {
    mkdirSync(tree, { recursive: true });
    for (const e of files) {
      const r = rel(e);
      const data = blobs.get(e.sha);
      if (!data) throw new GitError(`blob ${e.sha} missing`);
      const abs = join(tree, r);
      mkdirSync(dirname(abs), { recursive: true });
      if (e.mode === "120000") {
        const target = data.toString("utf8");
        if (!linkStaysInside(r, target))
          throw new SnapshotRefused(`${r} links outside the snapshot (${target.slice(0, 120)})`);
        symlinkSync(target, abs);
      } else writeFileSync(abs, data, { mode: e.mode === "100755" ? 0o555 : 0o444 });
    }
    const skills = findSkills(files.filter((e) => e.mode !== "120000").map(rel));
    const plugin = {
      name: o.plugin,
      version: "0.0.0",
      description: `${o.id} at ${o.commit.slice(0, 12)} (a fushid snapshot)`,
      skills: Object.values(skills.skills).map((f) => `./tree/${f}`),
      agents: [],
      commands: [],
    };
    mkdirSync(join(tmp, ".claude-plugin"));
    writeFileSync(join(tmp, ".claude-plugin", "plugin.json"), `${JSON.stringify(plugin, null, 2)}\n`, {
      mode: 0o444,
    });
    if (instructions && instructions.text !== "")
      writeFileSync(join(tmp, "instructions.md"), instructions.text, { mode: 0o444 });
    const info: Omit<SnapshotInfo, "dir" | "tree"> = {
      id: o.id,
      plugin: o.plugin,
      commit: o.commit,
      ...skills,
      files: files.length,
      hash: hashTree(tree),
      ...(instructions ? { instructions: instructions.names } : {}),
    };
    writeFileSync(join(tmp, "snapshot.json"), `${JSON.stringify(info, null, 2)}\n`, { mode: 0o444 });
    readOnly(tmp);
    if (existsSync(o.dir)) {
      // Another write won the race (or a broken one is there): keep a whole one, replace a broken one.
      const other = readSnapshot(o.dir);
      if (other && other.commit === o.commit) {
        removeTree(tmp);
        return other;
      }
      removeTree(o.dir);
    }
    renameSync(tmp, o.dir);
    return { ...info, dir: o.dir, tree: join(o.dir, "tree") };
  } catch (err) {
    removeTree(tmp);
    throw err;
  }
}

/** A repo snapshot's instruction text: its root CLAUDE.md and AGENTS.md (a link from one to the other once). */
async function readInstructions(
  git: SourceGit,
  gitDir: string,
  commit: string,
): Promise<{ names: string[]; text: string }> {
  const top = (await git.lsTree(gitDir, commit, [...INSTRUCTION_FILES])).filter((e) =>
    (INSTRUCTION_FILES as readonly string[]).includes(e.path),
  );
  const blobs = await git.blobs(
    gitDir,
    top.map((e) => e.sha),
  );
  const names: string[] = [];
  const parts: string[] = [];
  for (const name of INSTRUCTION_FILES) {
    const e = top.find((x) => x.path === name);
    if (e?.type !== "blob") continue;
    if (e.mode === "120000") continue; // a link (CLAUDE.md -> AGENTS.md): the target is read as itself
    const text = (blobs.get(e.sha) ?? Buffer.alloc(0)).subarray(0, MAX_INSTRUCTIONS_BYTES).toString("utf8");
    names.push(name);
    parts.push(`# ${name} (the repo's, at ${commit.slice(0, 12)})\n\n${text.trim()}`);
  }
  return { names, text: parts.join("\n\n") };
}

/** A repo snapshot's instructions text, or "" when it has none. */
export function snapshotInstructions(info: SnapshotInfo): string {
  try {
    return readFileSync(join(info.dir, "instructions.md"), "utf8");
  } catch {
    return "";
  }
}

function checkPath(p: string): void {
  if (p === "" || p.startsWith("/") || p.includes("\0"))
    throw new SnapshotRefused(`bad path ${p.slice(0, 80)}`);
  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === "..") throw new SnapshotRefused(`bad path ${p.slice(0, 120)}`);
    if (seg.toLowerCase() === ".git") throw new SnapshotRefused(`a .git path: ${p.slice(0, 120)}`);
  }
}

/** A relative link that resolves inside the tree (from the link's own folder). */
export function linkStaysInside(linkPath: string, target: string): boolean {
  if (target === "" || target.startsWith("/") || target.includes("\0")) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(linkPath), target));
  return resolved !== ".." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

/** Every folder holding a SKILL.md (not under a dot folder), by its folder name; duplicates dropped. */
export function findSkills(paths: readonly string[]): {
  skills: Record<string, string>;
  duplicates: string[];
  invalid: string[];
} {
  const byName = new Map<string, string[]>();
  const invalid: string[] = [];
  for (const p of paths) {
    if (posix.basename(p) !== "SKILL.md") continue;
    const folder = posix.dirname(p);
    if (folder === ".") continue;
    if (folder.split("/").some((s) => s.startsWith("."))) continue;
    const name = posix.basename(folder);
    if (!SKILL_NAME.test(name)) {
      invalid.push(folder);
      continue;
    }
    byName.set(name, [...(byName.get(name) ?? []), folder]);
  }
  const skills: Record<string, string> = {};
  const duplicates: string[] = [];
  for (const [name, folders] of [...byName].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (folders.length > 1) duplicates.push(name);
    else skills[name] = folders[0] as string;
  }
  return { skills, duplicates, invalid: invalid.sort() };
}

/** sha256 over every entry under `root`: path, kind and content (a link's target), sorted by path. */
export function hashTree(root: string): string {
  const h = createHash("sha256");
  const entries: string[] = [];
  const visit = (abs: string, rel: string) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) entries.push(`${r}\0l\0${readlinkSync(a)}`);
      else if (st.isDirectory()) visit(a, r);
      else if (st.isFile()) entries.push(`${r}\0${(st.mode & 0o111) !== 0 ? "x" : "f"}\0`);
    }
  };
  visit(root, "");
  for (const e of entries.sort()) {
    h.update(e);
    const [r, kind] = e.split("\0");
    if (kind !== "l") h.update(readFileSync(join(root, r as string)));
    h.update("\0");
  }
  return h.digest("hex");
}

function readOnly(dir: string): void {
  for (const name of readdirSync(dir)) {
    const a = join(dir, name);
    const st = lstatSync(a);
    if (st.isDirectory()) readOnly(a);
  }
  chmodSync(dir, 0o555);
}

/** Removes a folder fushid wrote, read-only folders included. */
export function removeTree(dir: string): void {
  if (!existsSync(dir)) return;
  const writable = (d: string) => {
    try {
      chmodSync(d, 0o755);
    } catch {}
    for (const name of readdirSync(d)) {
      const a = join(d, name);
      if (lstatSync(a).isDirectory()) writable(a);
    }
  };
  try {
    writable(dir);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

/** The commits a source has snapshots for, newest folder first. */
export function snapshotsOf(sourcesDir: string, id: string): string[] {
  try {
    return readdirSync(sourcesDir)
      .filter((n) => n.startsWith(`${id}@`) && /^[0-9a-f]{40}$/.test(n.slice(id.length + 1)))
      .map((n) => n.slice(id.length + 1));
  } catch {
    return [];
  }
}

/** A file inside a snapshot's tree: true when `rel` names a regular file there (no link, no `..`). */
export function snapshotFile(info: SnapshotInfo, rel: string): boolean {
  const n = normalize(rel);
  if (n.startsWith("..") || n.startsWith("/")) return false;
  let at = info.tree;
  const segs = n.split("/").filter((s) => s !== "");
  for (const [i, seg] of segs.entries()) {
    at = join(at, seg);
    try {
      const st = lstatSync(at);
      if (st.isSymbolicLink()) return false;
      if (i === segs.length - 1) return st.isFile();
      if (!st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return false;
}
