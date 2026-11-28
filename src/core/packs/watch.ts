// Which upstream changes of a skills source earn the owner an update card (skills management, owner
// decisions 2026-11-28). A card is offered only when the change from the pin to the branch's head touches a
// file under one of the source's watched paths, or a script a loaded pack's tool runs (`{source:<id>}/…`,
// the packs' ScriptRefs). Otherwise the check records the head as skipped quietly. The snapshot still holds
// the whole tree: this decides only whether the owner hears.
//
// The watched paths are the source's `paths` in the persona config when it has them. Without them:
//   - the folder of every skill the lock enables from the source (any session kind), at the pin and the head;
//   - the folder of the skill each pack script sits in (the script's own folder when it sits in no skill);
//   - every top-level folder of the source holding no skill that their code imports: a Python
//     `import <name>` / `from <name>`, or a relative path that climbs to it (`../<name>/`, `../../<name>`),
//     found in the pin's snapshot. Those folders are scanned too, until nothing new turns up.
// The import scan reads text only (no code runs) and is deliberately loose: a false match costs a card the
// owner didn't need, a miss costs one they did.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** One watched path and why it is watched (shown on the card). */
export interface Watched {
  /** A path pattern in the source's tree: `skills/alpha`, `skills/querying-*`, `lib`. */
  path: string;
  why: string;
}

export interface WatchSet {
  /** True when the persona config's `paths` set it. */
  explicit: boolean;
  paths: Watched[];
  /** The loaded packs' scripts from this source: always watched, file by file. */
  scripts: Array<{ path: string; tool: string }>;
}

/** Files that are docs, not code: never read for imports. */
const DOC_FILE = /\.(?:md|markdown|txt|rst|png|jpe?g|gif|svg|webp|pdf|json|ya?ml|toml|csv|lock)$/i;
const MAX_SCAN_FILES = 5000;
const MAX_SCAN_BYTES = 256 * 1024;

export interface WatchInput {
  /** The persona config's `paths` for the source, when set. */
  configured?: readonly string[];
  /** Skill names the lock enables from the source, in any kind. */
  enabled: readonly string[];
  /** Skill name → folder, at the pin and at the head. */
  pinSkills: Readonly<Record<string, string>>;
  headSkills: Readonly<Record<string, string>>;
  /** The loaded packs' scripts from this source. */
  scripts: ReadonlyArray<{ path: string; tool: string }>;
  /** The source's top-level folders (at the pin and the head). */
  tops: readonly string[];
  /** The pin's snapshot tree, for the import scan; undefined when it isn't there (every shared folder counts). */
  tree?: string;
}

/** The source's watched paths (see the header). */
export function watchSet(i: WatchInput): WatchSet {
  const scripts = dedupe(i.scripts.map((s) => ({ path: s.path, tool: s.tool })));
  if (i.configured && i.configured.length > 0)
    return {
      explicit: true,
      paths: i.configured.map((p) => ({ path: p.replace(/\/+$/, ""), why: "your paths" })),
      scripts,
    };
  const out = new Map<string, string>();
  const add = (path: string, why: string) => {
    if (!out.has(path)) out.set(path, why);
  };
  for (const name of [...new Set(i.enabled)].sort())
    for (const f of [i.pinSkills[name], i.headSkills[name]])
      if (f !== undefined) add(posix.normalize(f), `skill ${name}`);
  const folders = [...new Set([...Object.values(i.pinSkills), ...Object.values(i.headSkills)])].map((f) =>
    posix.normalize(f),
  );
  for (const s of scripts) {
    const skill = folders.filter((f) => s.path.startsWith(`${f}/`)).sort((a, b) => b.length - a.length)[0];
    const dir = posix.dirname(s.path);
    add(skill ?? (dir === "." ? s.path : dir), `script of ${s.tool}`);
  }
  const shared = sharedFolders(i.tops, folders);
  for (const [path, why] of importedShared(i.tree, [...out.keys()], shared, folders)) add(path, why);
  return { explicit: false, paths: [...out].map(([path, why]) => ({ path, why })), scripts };
}

function dedupe(xs: Array<{ path: string; tool: string }>): Array<{ path: string; tool: string }> {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = `${x.path}\0${x.tool}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The top-level folders that hold no skill, not dot folders. */
export function sharedFolders(tops: readonly string[], skillFolders: readonly string[]): string[] {
  return [...new Set(tops)]
    .filter(
      (t) => t !== "" && !t.startsWith(".") && !skillFolders.some((f) => f === t || f.startsWith(`${t}/`)),
    )
    .sort();
}

/**
 * The `shared` folders the code under `roots` imports (and the code in those, in turn), with why. Without a
 * tree to read, every shared folder counts: nothing can be ruled out.
 */
function importedShared(
  tree: string | undefined,
  roots: readonly string[],
  shared: readonly string[],
  skillFolders: readonly string[],
): Array<[string, string]> {
  if (roots.length === 0 || shared.length === 0) return [];
  if (!tree) return shared.map((f) => [f, "shared code (the pin's snapshot isn't there to read)"]);
  const found: Array<[string, string]> = [];
  const left = new Set(shared);
  const who = (root: string) => (skillFolders.includes(root) ? posix.basename(root) : root);
  const queue = roots.map((r) => ({ root: r, by: who(r) }));
  const budget = { files: MAX_SCAN_FILES };
  while (queue.length > 0 && left.size > 0 && budget.files > 0) {
    const { root, by } = queue.shift() as { root: string; by: string };
    for (const file of codeFiles(join(tree, root), budget)) {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const name of [...left])
        if (imports(text, name)) {
          left.delete(name);
          found.push([name, `imported by ${by}`]);
          queue.push({ root: name, by: name });
        }
      if (left.size === 0) break;
    }
  }
  return found;
}

/** The code files under `dir`: no links, no dot folders, not docs, at most MAX_SCAN_BYTES each. */
function codeFiles(dir: string, budget: { files: number }): string[] {
  const out: string[] = [];
  const visit = (abs: string, depth: number) => {
    if (depth > 12) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (budget.files <= 0) return;
      if (e.name.startsWith(".")) continue;
      const a = join(abs, e.name);
      if (e.isDirectory()) visit(a, depth + 1);
      else if (e.isFile() && !DOC_FILE.test(e.name)) {
        try {
          if (lstatSync(a).size > MAX_SCAN_BYTES) continue;
        } catch {
          continue;
        }
        budget.files--;
        out.push(a);
      }
    }
  };
  visit(dir, 0);
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `text` imports the top-level folder `name`: a Python import of it, or a relative path to it. */
export function imports(text: string, name: string): boolean {
  const n = escapeRe(name);
  const python = new RegExp(`^[ \\t]*(?:from|import)[ \\t]+${n}(?:[.\\s,;]|$)`, "m");
  const relative = new RegExp(`(?:\\.\\.[/\\\\])+${n}(?:[/\\\\"'\`\\s)]|$)`);
  return python.test(text) || relative.test(text);
}

/** Whether `pattern` names `file` or a folder it is under: `*` and `?` within a name, `**` any folders. */
export function underPattern(pattern: string, file: string): boolean {
  const p = pattern.replace(/\/+$/, "").split("/");
  const f = file.split("/");
  const seg = (glob: string, name: string) =>
    new RegExp(
      `^${glob
        .split("")
        .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeRe(c)))
        .join("")}$`,
    ).test(name);
  const match = (i: number, j: number): boolean => {
    if (i === p.length) return true; // the pattern is used up: the file is it, or under it
    if (j === f.length) return p.slice(i).every((x) => x === "**");
    const g = p[i] as string;
    if (g === "**") return match(i + 1, j) || match(i, j + 1);
    return seg(g, f[j] as string) && match(i + 1, j + 1);
  };
  return match(0, 0);
}

/** What of the watch set a change's files touch: each watched path or script hit, with how many files. */
export function touched(
  watch: WatchSet,
  files: readonly string[],
): Array<{ path: string; why: string; files: number }> {
  const hits: Array<{ path: string; why: string; files: number }> = [];
  for (const w of watch.paths) {
    const n = files.filter((f) => underPattern(w.path, f)).length;
    if (n > 0) hits.push({ ...w, files: n });
  }
  for (const s of watch.scripts)
    if (files.includes(s.path) && !hits.some((h) => underPattern(h.path, s.path)))
      hits.push({ path: s.path, why: `script of ${s.tool}`, files: 1 });
  return hits;
}

/** The watch set as one line for the owner: `skills/alpha (skill alpha), lib (imported by alpha)`. */
export function watchLine(watch: WatchSet, max = 8): string {
  const all = [
    ...watch.paths.map((w) => `${w.path} (${w.why})`),
    ...watch.scripts
      .filter((s) => !watch.paths.some((w) => underPattern(w.path, s.path)))
      .map((s) => `${s.path} (script of ${s.tool})`),
  ];
  if (all.length === 0) return "nothing (no skill enabled from it, no pack script)";
  return `${all.slice(0, max).join(", ")}${all.length > max ? ` (+${all.length - max} more)` : ""}`;
}
