// Where a pack's source folder may be (config-requests walkthrough §3.1): a folder only the owner writes.
// Never the home folder itself, FUSHI's home (its worktrees, clones and scratch folders), a temp or shared
// folder, `~/Downloads` or `~/Desktop`, or a folder sessions may write (a write grant, a repo's writable
// folders or coding trees); nor a folder holding one of those. Read from the real paths.
//
// The path is normalised first (a trailing `/` or `/.` names the same folder), and the folder itself is no
// link. A link on the way to it is fine only in a folder no session or tool may write: one there could be
// repointed after a card.
//
// And what a source holds (owner decision 2026-12-04): fushid checks a registered or proposed source itself,
// so a session never looks into the folder (a shell or git read of it can count as outside content, which
// blocks the very requests it was for). The folder must be one the rules above allow, be there, and hold a
// `pack.yaml` at its top that names the pack and its version. Only pack.yaml's `name` and `version` are read
// (both a fixed, bounded pattern); the install card loads the whole pack. When the top holds no pack.yaml
// naming the pack, the subfolders `<name>` and `packs/<name>` are tried. What a check says to a session is
// fushid's own wording: no name or text from the folder.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import type { PersonaConfig } from "../config/schema.ts";
import { isPackVersion, PACK_VERSION_MAX } from "../manifests/schema.ts";
import { readBounded } from "./load.ts";
import type { SnapshotInfo } from "./sources.ts";

export interface SourceLimits {
  /** The owner's home folder. */
  home: string;
  /** Folders a source may be neither in nor hold. */
  inside: readonly string[];
}

/** config.yaml's `packSources.<name>`: a folder on this machine, or a folder in a pinned skills source. */
export type PackSource = PersonaConfig["packSources"][string];

/**
 * The limits: `extra` (the folders sessions or tools may write) first, so a refusal names the grant rather
 * than a temp folder it sits in; then the fixed ones: FUSHI's home, the temp and shared folders, Downloads
 * and Desktop.
 */
export function sourceLimits(home: string, fushiHome: string, extra: readonly string[] = []): SourceLimits {
  return {
    home,
    inside: [
      ...extra,
      fushiHome,
      tmpdir(),
      "/tmp",
      "/private/tmp",
      "/var/tmp",
      "/private/var/tmp",
      "/var/folders",
      "/private/var/folders",
      "/Users/Shared",
      join(home, "Downloads"),
      join(home, "Desktop"),
    ],
  };
}

/** Why `dir` (absolute) can't be a pack's source folder, or undefined. */
export function sourceDirProblem(dir: string, l: SourceLimits): string | undefined {
  const real = realOf(dir);
  if (real === "/") return "the root folder";
  if (real === realOf(l.home)) return "the home folder itself";
  for (const d of l.inside) {
    const r = realOf(d);
    if (real === r || real.startsWith(`${r}/`)) return `inside ${d}`;
    if (r.startsWith(`${real}/`)) return `holding ${d}`;
  }
  return undefined;
}

/** The rule a `dir` source breaks, in the words every refusal uses. */
export const SOURCE_DIR_RULE =
  "a pack source is a folder FUSHI's sessions and tools can't write (not FUSHI's home, a temp or shared folder, Downloads or Desktop, a folder sessions or a loaded tool may write, or the home folder itself)";

/** pack.yaml at a source's top, at most (only its `name` and `version` are read). */
export const SOURCE_PACK_YAML_MAX = 256 * 1024;
const PACK_NAME = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * What a source holds now, as fushid finds it. `holds`: the folder, there, with a pack.yaml naming the pack
 * (`from` its real folder; `commit` a skills source's pin). `problem`: why not, in words a session can act
 * on, and `suggest`, a subfolder that holds the pack, as the source's `dir` or `path` would name it.
 * `unchecked`: a skills source with no pinned snapshot yet (its update card pins one).
 *
 * Every reason is fushid's own wording with only the source as registered, the pack's name, a version
 * (`isPackVersion`) and a commit in it: nothing written in the folder (a file or folder name, a message from
 * reading it) reaches a session, whose `pack_request` and `config_request` output keeps it clean.
 */
export type SourceCheck =
  | { state: "holds"; version: string; from: string; commit?: string }
  | { state: "problem"; reason: string; suggest?: string }
  | { state: "unchecked"; reason: string };

export interface SourceCheckOptions {
  /** Where a `dir` source may not be (`sourceLimits`, with the write grants and writable folders). */
  limits: SourceLimits;
  /** A skills source's snapshot at the lock's pin; without it a skills source's path isn't checked. */
  snapshot?: (id: string) => SnapshotInfo | undefined;
  /** For `~/`; default the user's home folder. */
  home?: string;
}

/** A value inline as code: no backtick of its own can end it. */
function code(v: string): string {
  return `\`${v.replace(/`/g, "'")}\``;
}

/** A source in words: ``folder `~/src/acme-pack` ``, ``folder `packs/acme` in skills source `team` ``. */
export function sourceWhere(source: PackSource): string {
  return "dir" in source
    ? `folder ${code(source.dir)}`
    : `folder ${code(source.path)} in skills source ${code(source.source)}`;
}

/** A `dir` source's folder: `~/` expanded, then normalised (a trailing `/` or `/.` names the same folder). */
export function sourceDirPath(dir: string, home: string = homedir()): string {
  return resolve(dir.startsWith("~/") ? join(home, dir.slice(2)) : dir);
}

/**
 * Links followed on the way to a source folder, at most (a loop ends here too): macOS's own limit (Linux
 * allows 40), so a path the walk accepts is one the system can open.
 */
export const SOURCE_LINK_HOPS_MAX = 32;

/**
 * The folder `abs` (absolute, normalised: `sourceDirPath`) as a `dir` source: its real path, resolved here
 * once, which is the path to open from then on; or why it can't be one, as the end of "the folder X …".
 * Its real path is one `sourceDirProblem` allows; it is no link itself; and the walk to it, each link
 * followed one hop at a time (a link to a link, a `..` in a link's target), passes through no folder a
 * session or tool may write, where a link could be repointed or a folder swapped between this check and the
 * read. Reads metadata only, never a file.
 */
export function sourcePathProblem(abs: string, l: SourceLimits): { real: string } | { problem: string } {
  const why = sourceDirProblem(abs, l);
  if (why) return { problem: `is ${why}: ${SOURCE_DIR_RULE}` };
  const parts = abs.split("/").filter((x) => x !== "");
  const last = parts.pop();
  if (last === undefined) return { problem: `is the root folder: ${SOURCE_DIR_RULE}` };
  const parent = walkLinks(parts, l);
  if (typeof parent !== "string") return parent;
  const at = join(parent, last);
  const st = lstatOf(at);
  if (!st) return { problem: "doesn't exist" };
  if (st.isSymbolicLink()) return { problem: "is a link: register the folder it points to" };
  if (!st.isDirectory()) return { problem: "isn't a folder" };
  return { real: at };
}

/** Why a walk can't pass a folder sessions or tools may write. */
const WRITABLE_ON_THE_WAY =
  "is reached through a folder FUSHI's sessions or tools may write, where a link could be repointed or a folder swapped after the card: register the folder by its real path, outside such folders";

/**
 * The real folder `parts` (from the root) name, each link followed one hop at a time (`readlink`, its
 * target read from the folder that holds it); refused when any folder the walk visits, a link's own folder
 * included, is one a session or tool may write. Or why not.
 */
function walkLinks(parts: readonly string[], l: SourceLimits): string | { problem: string } {
  const queue = [...parts];
  let real = "/";
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      real = dirname(real);
      continue;
    }
    const at = join(real, part);
    const st = lstatOf(at);
    if (!st) return { problem: "doesn't exist" };
    if (st.isSymbolicLink()) {
      if (++hops > SOURCE_LINK_HOPS_MAX)
        return { problem: `is reached through more than ${SOURCE_LINK_HOPS_MAX} links (a loop, perhaps)` };
      let target: string;
      try {
        target = readlinkSync(at);
      } catch {
        return { problem: "doesn't exist" };
      }
      if (target.startsWith("/")) real = "/";
      queue.unshift(...target.split("/"));
      continue;
    }
    if (!st.isDirectory()) return { problem: "doesn't exist" };
    if (insideLimits(at, l)) return { problem: WRITABLE_ON_THE_WAY };
    real = at;
  }
  return real;
}

/** Whether the folder `dir` is one of the limits' folders or inside one (by real path). */
function insideLimits(dir: string, l: SourceLimits): boolean {
  const real = realOf(dir);
  return l.inside.some((d) => {
    const r = realOf(d);
    return real === r || real.startsWith(`${r}/`);
  });
}

/** What `source` holds now for pack `name` (see the header). Reads only; never throws. */
export function checkPackSource(name: string, source: PackSource, o: SourceCheckOptions): SourceCheck {
  const where = sourceWhere(source);
  try {
    if ("dir" in source) {
      const p = sourcePathProblem(sourceDirPath(source.dir, o.home), o.limits);
      if ("problem" in p) return { state: "problem", reason: `the ${where} ${p.problem}` };
      const trimmed = source.dir.replace(/(?:\/\.?)+$/, "");
      return holds(name, p.real, where, (sub) => `${trimmed}/${sub}`);
    }
    const snap = o.snapshot?.(source.source);
    if (!snap)
      return {
        state: "unchecked",
        reason: `skills source ${code(source.source)} has no pinned snapshot yet, so its ${code(source.path)} isn't checked: each install card checks it`,
      };
    const at = `${where} at the pinned commit ${snap.commit.slice(0, 12)}`;
    const from = resolve(snap.tree, source.path);
    const rel = relative(snap.tree, from);
    if (rel === "" || rel.startsWith(".."))
      return { state: "problem", reason: `the ${at} leaves the source's tree` };
    const top = lstatOf(from);
    if (!top)
      return {
        state: "problem",
        reason: `the ${at} doesn't exist: if it was added upstream since, ask for a skills check (\`skills_request\` \`check\`, or \`/fushi skills check ${source.source}\`) to pin a newer commit, then register it`,
      };
    if (top.isSymbolicLink())
      return { state: "problem", reason: `the ${at} is a link: register the folder it points to` };
    if (!top.isDirectory()) return { state: "problem", reason: `the ${at} isn't a folder` };
    const real = realpathSync.native(from);
    if (!real.startsWith(`${realpathSync.native(snap.tree)}/`))
      return { state: "problem", reason: `the ${at} leaves the source's tree` };
    const r = holds(name, real, at, (sub) => `${source.path}/${sub}`);
    return r.state === "holds" ? { ...r, commit: snap.commit } : r;
  } catch {
    return { state: "problem", reason: `the ${where} couldn't be checked: reading it failed` };
  }
}

/**
 * The real folder `dir` (checked and resolved by the caller: opened as it is, never walked again), with a
 * pack.yaml at its top naming `name`; else why, with a subfolder that holds it. Only subfolders named from
 * the pack's own name are tried (`<name>`, `packs/<name>`): no name from the folder is listed or repeated.
 */
function holds(name: string, dir: string, where: string, suggest: (sub: string) => string): SourceCheck {
  const m = packYamlTop(dir);
  if (m === "none" || (typeof m === "object" && m.name !== name)) {
    const found = subfolderHolding(dir, name);
    const hint = found
      ? `; its subfolder ${code(found.sub)} holds it (version ${found.version}): register ${code(suggest(found.sub))}`
      : "";
    const reason =
      m === "none"
        ? `the ${where} has no pack.yaml at its top (a pack source is the folder that holds the pack's pack.yaml)${hint}`
        : `the ${where} has a pack.yaml that doesn't name pack ${code(name)}${hint}`;
    return { state: "problem", reason, ...(found ? { suggest: suggest(found.sub) } : {}) };
  }
  if (typeof m === "string") return { state: "problem", reason: `the ${where}'s pack.yaml ${m}` };
  if (!isPackVersion(m.version))
    return {
      state: "problem",
      reason: `the ${where}'s pack.yaml has no \`version\` the loader takes (a semantic version, such as 1.2.0, of at most ${PACK_VERSION_MAX} characters)`,
    };
  return { state: "holds", version: m.version, from: dir };
}

/** pack.yaml at `dir`'s top: its `name` and `version` as written, or why it can't be read ("none": absent). */
export function packYamlTop(dir: string): { name: unknown; version: unknown } | "none" | string {
  const file = join(dir, "pack.yaml");
  const st = lstatOf(file);
  if (!st) return "none";
  if (!st.isFile()) return "isn't a regular file";
  let buf: Buffer | undefined;
  try {
    buf = readBounded(file, SOURCE_PACK_YAML_MAX);
  } catch {
    return "isn't a regular file";
  }
  if (buf === undefined) return `is over ${SOURCE_PACK_YAML_MAX / 1024} KiB`;
  let raw: unknown;
  try {
    raw = parse(buf.toString("utf8"));
  } catch {
    return "doesn't parse as YAML";
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "isn't a YAML mapping";
  const o = raw as Record<string, unknown>;
  return { name: o.name, version: o.version };
}

/** The subfolder `<name>` or `packs/<name>` of `dir` (real folders, no link) whose pack.yaml names `name`. */
function subfolderHolding(dir: string, name: string): { sub: string; version: string } | undefined {
  if (!PACK_NAME.test(name)) return undefined;
  for (const sub of [name, `packs/${name}`]) {
    let at = dir;
    let ok = true;
    for (const part of sub.split("/")) {
      at = join(at, part);
      const st = lstatOf(at);
      if (!st?.isDirectory() || st.isSymbolicLink()) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const m = packYamlTop(at);
    if (typeof m === "object" && m.name === name && isPackVersion(m.version))
      return { sub, version: m.version };
  }
  return undefined;
}

function lstatOf(p: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/**
 * A folder's real path (its case as stored, links resolved); for one that isn't there, its nearest existing
 * parent's real path with the rest appended (`/var/…` and `/private/var/…` compare equal on macOS).
 */
function realOf(p: string): string {
  const rest: string[] = [];
  for (let cur = resolve(p); ; ) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch {}
    const up = dirname(cur);
    if (up === cur) return resolve(p);
    rest.unshift(basename(cur));
    cur = up;
  }
}
