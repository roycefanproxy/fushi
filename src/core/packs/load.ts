// The pack loader (T14, walkthrough knowledge.md §2.1–2.2): the packs the persona config lists, in order,
// at start and again whenever a pack, the lock or the list changes (skills and packs: live, no restart);
// bundled ones (`git`, `knowledge`) from the install, every other from `~/.fushi/packs/<name>/`.
// A pack is data, never code: `pack.yaml`, tool manifests (T8 schemas), owner-session skills, an optional
// `policy.yaml` and knowledge docs. A pack that fails a check is refused as a whole and fushid starts
// without it; a doc that fails is left out. Reads files only; runs nothing.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { SchemaVersionError } from "../config/version.ts";
import { type Doc, parseDoc, REPO_DOCS_PACK } from "../knowledge/doc.ts";
import { Library, type PackIndex } from "../knowledge/library.ts";
import {
  ManifestError,
  type OldRoleUse,
  type PackFile,
  type ProgramSpec,
  parsePackFile,
  parseToolsYaml,
  programBase,
  type SelfCheckSpec,
  type ToolSpec,
} from "../manifests/schema.ts";
import { secretValueReason } from "../process/envshape.ts";
import { lstatOf } from "../util/files.ts";
import { insideAny } from "../util/paths.ts";
import { cutAt, visibleName } from "./card.ts";
import { Policy, PolicyFile, usesOldRoomsKey } from "./policy.ts";
import { fenced, NOTICE_NOT_TO_FUSHI } from "./refusal-notice.ts";
import { type SnapshotInfo, snapshotFile } from "./sources.ts";

export const BUNDLED_PACKS: ReadonlySet<string> = new Set(["git", "knowledge"]);
/** The only skill name a non-bundled pack may not use: the one thin knowledge skill is the core's. */
const KNOWLEDGE_SKILL = "knowledge";
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_FILES = 5000;
/** The most a pack's files may hold together, as the loader reads them. */
const MAX_BYTES = 256 * 1024 * 1024;

/** The most a pack folder read may hold: files (and, separately, folders) and bytes in all. */
export interface WalkLimits {
  files: number;
  bytes: number;
}
const LOADER_LIMITS: WalkLimits = { files: MAX_FILES, bytes: MAX_BYTES };

/** The install's `packs/` folder: next to the package's `package.json`, from `src/` and from `dist/` alike. */
export function bundledPacksDir(from: string = fileURLToPath(import.meta.url)): string {
  let dir = dirname(from);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "package.json")) && existsSync(join(dir, "packs"))) return join(dir, "packs");
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return resolve(dirname(from), "../../../packs");
}

export interface LoadPacksOptions {
  /** Persona config `packs`, in load order. */
  names: readonly string[];
  /** The install's `packs/` folder. */
  bundledDir: string;
  /** `~/.fushi/packs`. */
  homeDir: string;
  /** fushid's own tool names: a manifest tool may not take one. */
  reservedTools: ReadonlySet<string>;
  /** The ACL's chat handles at start (restricted docs' audiences are checked against them). */
  handles: ReadonlySet<string>;
  /** Loaded secret values: a doc holding one is refused. */
  secrets: Iterable<string>;
  /** Built-in and configured person-identifying patterns (the packs' own are added). */
  identifiers: ReadonlyArray<{ name: string; regex: RegExp }>;
  now?: () => Date;
  /**
   * Skills and packs: the pinned source snapshots a manifest's `{source:<id>}` resolves to (the lock's pin),
   * and `~/.fushi/sources` (no `command[0]` may point into it).
   */
  sources?: { dir: string; resolve: (id: string) => SnapshotInfo | undefined };
  /**
   * One pack read from another folder: a pack install's plan (./install.ts) loads the candidate version
   * from a scratch copy, in the live load, while every check still uses the real `homeDir` and `bundledDir`.
   */
  stageAt?: { name: string; dir: string };
}

/** A typed tool's script in a source snapshot (the update check names the tools a changed script backs). */
export interface ScriptRef {
  tool: string;
  source: string;
  commit: string;
  /** The script's path in the source's tree. */
  path: string;
}

export interface LoadedPack {
  name: string;
  version: string;
  description: string;
  dir: string;
  bundled: boolean;
  /** sha256 over the pack's files (relative path and content, sorted). */
  hash: string;
  tools: ToolSpec[];
  skills: Array<{ name: string; dir: string }>;
  docs: number;
  groupSafeDocs: number;
  restrictedDocs: number;
  alertSources: number;
  /** Executable files in the pack: listed, never run. */
  executables: string[];
  /** Its tools' scripts in source snapshots. */
  scripts: ScriptRef[];
  /** `pack.yaml`'s `programs`: how to read a program's version, the versions its tools expect. */
  programs: Record<string, ProgramSpec>;
  /** `pack.yaml`'s `selfCheck`: run by fushid on each candidate version before its card (./install.ts). */
  selfCheck?: SelfCheckSpec;
}

/** A program's version settings from one pack's `pack.yaml` (CLI version drift). */
export interface ProgramSetting extends ProgramSpec {
  pack: string;
  /** As the pack's tools name it in `command[0]`. */
  program: string;
}

export interface DocProblem {
  id: string;
  reason: string;
}

export interface PackLoad {
  packs: LoadedPack[];
  /**
   * Each refused pack: `reason`, the loader's own words, which may quote the pack (the owner's); `fault`,
   * the kind of problem in fixed words a session may read (`packFaultText`).
   */
  refused: Array<{ name: string; reason: string; fault?: PackFault }>;
  tools: ToolSpec[];
  skills: Array<{ pack: string; name: string; dir: string }>;
  /** Every loaded tool's scripts in source snapshots. */
  scripts: ScriptRef[];
  /** Every loaded pack's `programs` settings, in load order. */
  programs: ProgramSetting[];
  library: Library;
  policy: Policy;
  /** Docs left out. */
  refusedDocs: DocProblem[];
  /** Docs loaded with a note (owner-only for want of a class, demoted by the content check). */
  docNotes: DocProblem[];
  /** Restricted docs' audience handles that match no allowlisted chat. */
  unmatchedAudience: Array<{ id: string; handle: string }>;
  /** Index problems: broken links, docs no index line links. */
  indexNotes: string[];
  /** Every loaded pack's `knowledge/` folder: denied to every session (Q6). */
  knowledgeDirs: string[];
  /** Old names a loaded pack's files still use, each read as its new one (fushid logs each once). */
  renamed: RenamedName[];
  /**
   * The loaded packs whose `pack.yaml` doesn't say its `schemaVersion`: read as 1 (genericity plan §4.4); the
   * owner hears once per pack, across restarts.
   */
  unversioned: string[];
}

/** A pack file's old name for a key or role, read as the new one. */
export interface RenamedName {
  pack: string;
  /** The file, relative to the pack (`policy.yaml`, `skills/x/tools.yaml`), and the tool for a role. */
  where: string;
  old: string;
  now: string;
}

/**
 * Why a pack is refused, in words a session may read (owner decision 2026-12-04): the kind of problem and
 * the kind of file, fixed text only. The loader's own reason quotes the pack (a file's name, a key, a value,
 * a YAML error's excerpt of the line), and a pack's text can't keep a session clean, so a session asking for
 * an install hears only this (./install.ts); the owner gets the reason itself, from fushid.
 */
export const PACK_FAULTS = {
  folder: "its folder is missing, a link or not a folder",
  "files-link": "a file in it is a link (a pack holds regular files only)",
  "files-irregular": "a file in it isn't a regular file",
  "files-many": "it has more files or folders than a pack may",
  "files-big": "its files come to more than a pack may hold",
  "pack-missing": "it has no pack.yaml at its top",
  "pack-yaml": "its pack.yaml isn't valid YAML",
  "pack-format":
    "its pack.yaml doesn't follow the pack format (a key it doesn't take, or a value missing or of the wrong kind)",
  "pack-version": "its pack.yaml's schemaVersion isn't one this FUSHI reads",
  "pack-name": "its pack.yaml names another pack",
  "pack-reserved": "its name is reserved",
  "pack-programs":
    "its pack.yaml's programs settings break a rule (a program none of its tools runs, env set twice, under two spellings, or also passed by a tool)",
  "pack-secret": "its pack.yaml's programs env holds a value that is, or looks like, a secret",
  "pack-self-check": "its pack.yaml's selfCheck runs a program from inside a pack or a source",
  "tools-yaml": "a tools.yaml (the pack's or a skill's) isn't valid YAML",
  "tools-format":
    "a tools.yaml (the pack's or a skill's) doesn't follow the tool format (a key it doesn't take, or a value missing or of the wrong kind)",
  "tools-program": "a tool in a tools.yaml runs a program from inside a pack or a source",
  "tools-path": "a tool in a tools.yaml names a path in a pack, the packs folder or the sources folder",
  "tools-twice": "a tools.yaml names one tool twice",
  "tools-source": "a tool in a tools.yaml runs a script that isn't in a pinned skills source",
  "skill-name": "a skill folder's name isn't lowercase letters, digits, - and _",
  "skill-missing": "a skill folder has no SKILL.md",
  "skill-reserved": "it carries the knowledge skill, which only FUSHI's bundled knowledge pack may",
  "policy-yaml": "its policy.yaml isn't valid YAML",
  "policy-format":
    "its policy.yaml doesn't follow the policy format (a key it doesn't take, or a value missing or of the wrong kind)",
  "knowledge-index": "its knowledge folder has docs but no index.md",
  "names-fushi": "a tool takes the name of one of FUSHI's own tools",
  "names-taken": "a tool name, role or skill name is taken already (by another pack, or twice in it)",
  error: "the loader stopped on an error reading it",
} as const;
export type PackFault = keyof typeof PACK_FAULTS;

/** A refusal's fault in a session's words (`error` when it has none). */
export function packFaultText(fault: PackFault | undefined): string {
  return PACK_FAULTS[fault ?? "error"];
}

class PackRefused extends Error {
  readonly fault: PackFault;
  constructor(message: string, fault: PackFault) {
    super(
      cutAt(
        message
          .replace(/✖\s*/g, "")
          .replace(/\s*\n\s*/g, " ")
          .trim(),
        500,
      ),
    );
    this.fault = fault;
  }
}

/** The fault a loader or a pack folder read threw (`error` for anything but a refusal of its own). */
export function packFaultOf(err: unknown): PackFault {
  return err instanceof PackRefused ? err.fault : "error";
}

interface Staged {
  pack: LoadedPack;
  /** Whether pack.yaml says its `schemaVersion`. */
  declared: boolean;
  policy?: PolicyFile;
  renamed: RenamedName[];
  docFiles: Array<{ path: string; text: string }>;
  index?: { lines: string[] };
}

/** The options as a load uses them: the secret values read into a list. */
type Loading = LoadPacksOptions & { secrets: string[] };

/** Loads the listed packs. Never throws for a bad pack: it is refused and reported. */
export function loadPacks(options: LoadPacksOptions): PackLoad {
  // The secret values, read once: staging checks a program's fixed environment against them, docs after.
  const o: Loading = { ...options, secrets: [...options.secrets] };
  const refused: PackLoad["refused"] = [];
  const staged: Staged[] = [];
  const tools = new Map<string, string>();
  const skills = new Map<string, string>();
  // T12: at most one loaded tool per code-host role.
  const roles = new Map<string, string>();
  for (const name of o.names) {
    try {
      const s = stagePack(name, o);
      const mine = new Set<string>();
      for (const t of s.pack.tools) {
        if (o.reservedTools.has(t.name))
          throw new PackRefused(`tool name \`${t.name}\` is one of fushid's own`, "names-fushi");
        const other = tools.get(t.name);
        if (other)
          throw new PackRefused(`tool name \`${t.name}\` is already taken (pack ${other})`, "names-taken");
        if (t.role) {
          const taken = roles.get(t.role) ?? (mine.has(t.role) ? name : undefined);
          if (taken)
            throw new PackRefused(`role \`${t.role}\` is already served (pack ${taken})`, "names-taken");
          mine.add(t.role);
        }
      }
      for (const t of s.pack.tools) if (t.role) roles.set(t.role, name);
      for (const sk of s.pack.skills) {
        const other = skills.get(sk.name);
        if (other)
          throw new PackRefused(`skill \`${sk.name}\` is already taken (pack ${other})`, "names-taken");
      }
      for (const t of s.pack.tools) tools.set(t.name, name);
      for (const sk of s.pack.skills) skills.set(sk.name, name);
      staged.push(s);
    } catch (err) {
      // Whatever was thrown: a non-Error has no message, and a refusal's reason is always text.
      refused.push({
        name,
        reason: err instanceof Error ? err.message : String(err),
        fault: packFaultOf(err),
      });
    }
  }

  const policy = new Policy(
    staged.filter((s) => s.policy).map((s) => ({ pack: s.pack.name, policy: s.policy as PolicyFile })),
  );
  const identifiers = [...o.identifiers, ...policy.personPatterns()];
  const today = (o.now?.() ?? new Date()).toISOString().slice(0, 10);
  const secrets = o.secrets;
  const docs: Doc[] = [];
  const indexes: PackIndex[] = [];
  const refusedDocs: DocProblem[] = [];
  const docNotes: DocProblem[] = [];
  const unmatchedAudience: PackLoad["unmatchedAudience"] = [];
  const indexNotes: string[] = [];
  for (const s of staged) {
    const mine: Doc[] = [];
    for (const f of s.docFiles) {
      const r = parseDoc(s.pack.name, f.path, f.text, { secrets, identifiers, today });
      const id = `${s.pack.name}/${f.path.replace(/\.md$/i, "")}`;
      if (!r.ok) {
        refusedDocs.push({ id, reason: r.reason });
        continue;
      }
      for (const w of r.warnings) docNotes.push({ id, reason: w });
      for (const h of r.doc.audience) if (!o.handles.has(h)) unmatchedAudience.push({ id, handle: h });
      mine.push(r.doc);
    }
    docs.push(...mine);
    s.pack.docs = mine.length;
    s.pack.groupSafeDocs = mine.filter((d) => d.class === "group-safe").length;
    s.pack.restrictedDocs = mine.filter((d) => d.class === "restricted").length;
    if (s.index) {
      const byPath = new Map(mine.map((d) => [d.path, d.id]));
      const links = new Map<number, string>();
      const linked = new Set<string>();
      s.index.lines.forEach((line, i) => {
        for (const m of line.matchAll(/\]\(([^)\s#]+\.md)(?:#[^)]*)?\)/g)) {
          const target = normalize(m[1] as string)
            .split(sep)
            .join("/");
          const id = byPath.get(target);
          if (id === undefined) {
            if (!refusedDocs.some((d) => d.id === `${s.pack.name}/${target.replace(/\.md$/i, "")}`))
              indexNotes.push(
                `${s.pack.name}/knowledge/index.md line ${i + 1} links ${target}, which isn't a doc`,
              );
            continue;
          }
          if (!links.has(i)) links.set(i, id);
          linked.add(id);
        }
      });
      for (const d of mine)
        if (!linked.has(d.id)) indexNotes.push(`${d.id} isn't linked from its pack's index`);
      indexes.push({ pack: s.pack.name, lines: s.index.lines, links });
    }
  }

  const packs = staged.map((s) => s.pack);
  return {
    packs,
    refused,
    tools: packs.flatMap((p) => p.tools),
    skills: packs.flatMap((p) => p.skills.map((sk) => ({ pack: p.name, ...sk }))),
    scripts: packs.flatMap((p) => p.scripts),
    programs: packs.flatMap((p) =>
      Object.entries(p.programs).map(([program, spec]) => ({ pack: p.name, program, ...spec })),
    ),
    library: new Library(docs, indexes),
    policy,
    refusedDocs,
    docNotes,
    unmatchedAudience,
    indexNotes,
    knowledgeDirs: staged
      .filter((s) => s.docFiles.length > 0 || s.index)
      .map((s) => join(s.pack.dir, "knowledge")),
    renamed: staged.flatMap((s) => s.renamed),
    unversioned: staged.filter((s) => !s.declared).map((s) => s.pack.name),
  };
}

function stagePack(name: string, o: Loading): Staged {
  if (name === REPO_DOCS_PACK)
    throw new PackRefused(
      `the name \`${REPO_DOCS_PACK}\` is reserved for repos' own knowledge docs`,
      "pack-reserved",
    );
  const bundled = BUNDLED_PACKS.has(name);
  const dir =
    o.stageAt?.name === name ? resolve(o.stageAt.dir) : resolve(bundled ? o.bundledDir : o.homeDir, name);
  const top = lstatOf(dir);
  if (!top) throw new PackRefused(`${dir} doesn't exist`, "folder");
  if (top.isSymbolicLink()) throw new PackRefused(`${dir} is a symlink`, "folder");
  if (!top.isDirectory()) throw new PackRefused(`${dir} isn't a folder`, "folder");
  const files = walk(dir);
  const has = (p: string) => files.has(p);
  const read = (p: string) => files.get(p) as Buffer;
  if (!has("pack.yaml")) throw new PackRefused("no pack.yaml", "pack-missing");
  let meta: PackFile;
  let declared: boolean;
  try {
    ({ pack: meta, declared } = parsePackFile(read("pack.yaml").toString("utf8")));
  } catch (err) {
    // A version refusal names the file itself ("pack.yaml has schemaVersion 2, …").
    if (err instanceof SchemaVersionError) throw new PackRefused(err.message, "pack-version");
    throw new PackRefused(
      `pack.yaml: ${(err as Error).message}`,
      err instanceof ManifestError && err.kind === "yaml" ? "pack-yaml" : "pack-format",
    );
  }
  if (meta.name !== name)
    throw new PackRefused(`pack.yaml names it "${meta.name}", not "${name}"`, "pack-name");

  const tools: ToolSpec[] = [];
  const scripts: ScriptRef[] = [];
  const renamed: RenamedName[] = [];
  const noProgramIn = [dir, o.bundledDir, o.homeDir, ...(o.sources ? [o.sources.dir] : [])];
  // Every spelling of those folders an argument could use (as resolved, real, `~/`), for the data rule below.
  const noPathTo = pathForms(noProgramIn);
  const addTools = (path: string) => {
    let parsed: ToolSpec[];
    const oldRoles: OldRoleUse[] = [];
    try {
      parsed = parseToolsYaml(read(path).toString("utf8"), oldRoles).tools;
    } catch (err) {
      throw new PackRefused(
        `${path}: ${err instanceof ManifestError ? err.message : String(err)}`,
        err instanceof ManifestError && err.kind === "yaml" ? "tools-yaml" : "tools-format",
      );
    }
    for (const r of oldRoles)
      renamed.push({
        pack: name,
        where: `${path} (tool ${r.tool})`,
        old: `role: ${r.old}`,
        now: `role: ${r.now}`,
      });
    for (const t of parsed) {
      const program = t.command[0] ?? "";
      if (program.includes("/") && (!isAbsolute(program) || insideAny(resolve(program), noProgramIn)))
        throw new PackRefused(
          `${path}: ${t.name} runs a program from inside a pack or a source (run a script with an interpreter: python3 -I {source:<id>}/…)`,
          "tools-program",
        );
      // Packs are data: no argument names a file in a pack, the packs folder or the sources folder (a
      // script there would change without its tool's manifest hash changing). A script runs from a pinned
      // source, `{source:<id>}/…`, resolved below.
      const into = t.command.findIndex((a, i) => i > 0 && pointsInto(a, noPathTo));
      if (into > 0)
        throw new PackRefused(
          `${path}: ${t.name}: its command's item ${into} (${clip(t.command[into] as string, 120)}) names a path in a pack, the packs folder or the sources folder: a pack's files are data, never run or read by its tools (a script runs from a skills source: python3 -I {source:<id>}/…)`,
          "tools-path",
        );
      // A check's arguments are a command's items too: none names a path in a pack.
      const intoCheck = (t.check?.args ?? []).findIndex((a) => pointsInto(a, noPathTo));
      if (intoCheck >= 0)
        throw new PackRefused(
          `${path}: ${t.name}: its check's argument ${intoCheck + 1} (${clip(t.check?.args[intoCheck] as string, 120)}) names a path in a pack, the packs folder or the sources folder: a pack's files are data, never run or read by its tools`,
          "tools-path",
        );
      if (tools.some((x) => x.name === t.name))
        throw new PackRefused(`${path}: tool name \`${t.name}\` twice`, "tools-twice");
      tools.push(resolveSources(t, path, o, scripts));
    }
  };
  if (has("tools.yaml")) addTools("tools.yaml");

  const skills: Array<{ name: string; dir: string }> = [];
  const skillDirs = new Set<string>();
  for (const p of files.keys()) {
    const m = /^skills\/([^/]+)\//.exec(p);
    if (m) skillDirs.add(m[1] as string);
  }
  for (const s of [...skillDirs].sort()) {
    if (!SKILL_NAME.test(s))
      throw new PackRefused(
        `skills/${s}: a skill folder name is lowercase letters, digits, - and _`,
        "skill-name",
      );
    if (!has(`skills/${s}/SKILL.md`)) throw new PackRefused(`skills/${s} has no SKILL.md`, "skill-missing");
    if (s === KNOWLEDGE_SKILL && name !== "knowledge")
      throw new PackRefused("only the bundled knowledge pack carries the knowledge skill", "skill-reserved");
    if (has(`skills/${s}/tools.yaml`)) addTools(`skills/${s}/tools.yaml`);
    skills.push({ name: s, dir: join(dir, "skills", s) });
  }

  // CLI version drift: a pack says how to read the versions of programs its own tools run, nothing else. Its
  // version settings name the program as the tools spell it; `env` alone, by its file name.
  const programs = meta.programs ?? {};
  for (const [program, spec] of Object.entries(programs)) {
    const versioned =
      spec.versionArgs !== undefined || spec.versionPattern !== undefined || spec.expect !== undefined;
    const runs = versioned
      ? tools.some((t) => t.command[0] === program)
      : tools.some((t) => programBase(t.command[0] ?? "") === programBase(program));
    if (!runs)
      throw new PackRefused(
        `pack.yaml: programs.${program}: no tool of this pack runs it (command[0])`,
        "pack-programs",
      );
  }
  // A program's fixed environment goes onto each of this pack's tools that runs it, matched by file name
  // (case folded), so the manifest hash covers it. Refused: a value that holds or looks like a secret; tools
  // that run the program under different spellings; a name a tool also passes from fushid's environment.
  const envKeys = new Map<string, string>();
  for (const [program, spec] of Object.entries(programs)) {
    if (Object.keys(spec.env ?? {}).length === 0) continue;
    const other = envKeys.get(programBase(program));
    if (other !== undefined)
      throw new PackRefused(
        `pack.yaml: programs.${other} and programs.${program} both set env for ${programBase(program)}: set it under one key`,
        "pack-programs",
      );
    envKeys.set(programBase(program), program);
  }
  for (const [program, spec] of Object.entries(programs)) {
    const env = spec.env ?? {};
    const names = Object.keys(env);
    if (names.length === 0) continue;
    for (const [name, value] of Object.entries(env)) {
      const reason = secretValueReason(value, o.secrets);
      if (reason)
        throw new PackRefused(
          `pack.yaml: programs.${program}.env.${name}: ${reason}: a pack's files hold no secret`,
          "pack-secret",
        );
    }
    const base = programBase(program);
    const mine = tools.filter((t) => programBase(t.command[0] ?? "") === base);
    const spellings = [...new Set(mine.map((t) => t.command[0] ?? ""))].sort();
    if (spellings.length > 1)
      throw new PackRefused(
        `pack.yaml: programs.${program}.env: the pack's tools run ${base} as ${spellings.join(", ")}: spell it one way`,
        "pack-programs",
      );
    for (const [i, t] of tools.entries()) {
      if (programBase(t.command[0] ?? "") !== base) continue;
      const both = names.filter((n) => t.env.includes(n));
      if (both.length > 0)
        throw new PackRefused(
          `pack.yaml: programs.${program}.env sets ${both.join(", ")}, which tool ${t.name} also passes from fushid's environment (env): set it in one place`,
          "pack-programs",
        );
      tools[i] = { ...t, programEnv: { ...env } };
    }
  }

  // The pack's self-check (owner decision 2026-12-18) runs a program as a tool does: never one from a pack or
  // a source (a script in the pack runs with an interpreter, by its path relative to the pack's folder).
  const checker = meta.selfCheck?.command[0];
  if (checker?.includes("/") && insideAny(resolve(checker), noProgramIn))
    throw new PackRefused(
      `pack.yaml: selfCheck runs a program from inside a pack or a source (run a script in the pack with an interpreter: [python3, -I, checks/…])`,
      "pack-self-check",
    );

  let policy: PolicyFile | undefined;
  if (has("policy.yaml")) {
    let raw: unknown;
    try {
      raw = parse(read("policy.yaml").toString("utf8"));
    } catch (err) {
      throw new PackRefused(
        `policy.yaml isn't YAML: ${(err as Error).message.split("\n")[0]}`,
        "policy-yaml",
      );
    }
    const r = PolicyFile.safeParse(raw ?? {});
    if (!r.success)
      throw new PackRefused(
        `policy.yaml: ${z.prettifyError(r.error).split("\n").slice(0, 3).join(" ")}`,
        "policy-format",
      );
    policy = r.data;
    if (usesOldRoomsKey(raw))
      renamed.push({ pack: name, where: "policy.yaml", old: "war_rooms", now: "incident_rooms" });
  }

  const docFiles: Staged["docFiles"] = [];
  for (const [p, buf] of files) {
    if (!p.startsWith("knowledge/") || !p.toLowerCase().endsWith(".md") || p === "knowledge/index.md")
      continue;
    docFiles.push({ path: p.slice("knowledge/".length), text: buf.toString("utf8") });
  }
  docFiles.sort((a, b) => (a.path < b.path ? -1 : 1));
  let index: Staged["index"];
  if (has("knowledge/index.md")) {
    const lines = read("knowledge/index.md").toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    index = { lines };
  } else if (docFiles.length > 0)
    throw new PackRefused("knowledge/ has docs but no index.md", "knowledge-index");

  // Each tool carries its pack's files hash: a clean taint pin covers it (../manifests/hash.ts `taintHash`),
  // so a change to any file of the pack, one a command could read included, lapses the pin.
  const hash = filesHash(files);
  return {
    pack: {
      name,
      version: meta.version,
      description: meta.description,
      dir,
      bundled,
      hash,
      tools: tools.map((t) => ({ ...t, packHash: hash })),
      skills,
      docs: 0,
      groupSafeDocs: 0,
      restrictedDocs: 0,
      alertSources: policy?.alert_sources.length ?? 0,
      executables: [...executables(dir, files.keys())],
      scripts,
      programs,
      ...(meta.selfCheck ? { selfCheck: meta.selfCheck } : {}),
    },
    declared,
    ...(policy ? { policy } : {}),
    renamed,
    docFiles,
    ...(index ? { index } : {}),
  };
}

/**
 * A tool with each `{source:<id>}` element resolved to the file in the source's pinned snapshot (a regular
 * file there, or the pack is refused). The schema already holds the element's shape: the prefix opens it,
 * a fixed `/path` follows, no placeholders.
 */
function resolveSources(t: ToolSpec, file: string, o: LoadPacksOptions, scripts: ScriptRef[]): ToolSpec {
  if (!t.command.some((e) => e.startsWith("{source:"))) return t;
  const command = t.command.map((element) => {
    const m = /^\{source:([a-z][a-z0-9_-]{0,47})\}(\/.*)$/.exec(element);
    if (!m) return element;
    const id = m[1] as string;
    const rel = (m[2] as string).slice(1);
    const snap = o.sources?.resolve(id);
    if (!snap)
      throw new PackRefused(
        `${file}: ${t.name} uses {source:${id}}, which has no pinned snapshot in the lock`,
        "tools-source",
      );
    if (!snapshotFile(snap, rel))
      throw new PackRefused(
        `${file}: ${t.name}: ${rel} isn't a file in ${id}@${snap.commit.slice(0, 12)}`,
        "tools-source",
      );
    scripts.push({ tool: t.name, source: id, commit: snap.commit, path: rel });
    return join(snap.tree, rel);
  });
  return { ...t, command };
}

/** Every regular file under `dir` by relative path (`/`-separated); dotfiles skipped; a symlink refuses. */
/** sha256 over a pack's files (relative path and content, sorted): `LoadedPack.hash`. */
export function filesHash(files: ReadonlyMap<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const p of [...files.keys()].sort())
    hash
      .update(p)
      .update("\0")
      .update(files.get(p) as Buffer)
      .update("\0");
  return hash.digest("hex");
}

/**
 * A pack folder's files as the loader reads them (dot-files left out; a symlink, or more files, folders or
 * bytes than `limits` (default the loader's), throws before reading past it), relative path → content.
 * With `modes`, each file's mode as the walk's own look found it (no second look that could race).
 */
export function readPackDir(
  dir: string,
  limits: WalkLimits = LOADER_LIMITS,
  modes?: Map<string, number>,
): Map<string, Buffer> {
  return walk(dir, limits, modes);
}

/** A pack folder's hash as the loader computes it; sha256 of nothing when there is no folder. */
export function packDirHash(dir: string): string {
  if (!lstatOf(dir)?.isDirectory()) return createHash("sha256").update("").digest("hex");
  return filesHash(walk(dir));
}

/**
 * Every regular file under `dir`: each entry lstat-ed before anything is read, the running file and folder
 * counts and byte total checked against `limits` before each read, and each read bounded by what is left.
 */
function walk(
  dir: string,
  limits: WalkLimits = LOADER_LIMITS,
  modes?: Map<string, number>,
): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let bytes = 0;
  let folders = 0;
  const visit = (abs: string, rel: string) => {
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith(".")) continue;
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink())
        throw new PackRefused(`${r} is a symlink (a pack holds regular files only)`, "files-link");
      if (st.isDirectory()) {
        if (++folders > limits.files)
          throw new PackRefused(`more than ${limits.files} folders`, "files-many");
        visit(a, r);
      } else if (st.isFile()) {
        if (out.size >= limits.files) throw new PackRefused(`more than ${limits.files} files`, "files-many");
        if (bytes + st.size > limits.bytes) throw new PackRefused(overBytes(limits), "files-big");
        const buf = readBounded(a, limits.bytes - bytes);
        if (buf === undefined) throw new PackRefused(overBytes(limits), "files-big");
        bytes += buf.length;
        out.set(r, buf);
        modes?.set(r, st.mode);
      }
    }
  };
  visit(dir, "");
  return out;
}

const overBytes = (limits: WalkLimits) => `its files come to over ${limits.bytes / 1024 / 1024} MiB`;

/**
 * A regular file's content, never following a link, or undefined when it holds more than `max` bytes; a
 * link or anything but a regular file throws.
 */
export function readBounded(path: string, max: number): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new PackRefused(`${path} isn't a regular file`, "files-irregular");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, max + 1 - total));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      total += n;
      if (total > max) return undefined;
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** A folder as an argument could spell it: resolved, its real path, and `~/…` under the home folder. */
function pathForms(dirs: readonly string[]): string[] {
  const home = homedir();
  const out = new Set<string>();
  for (const d of dirs) {
    const forms = [resolve(d)];
    try {
      forms.push(realpathSync(d));
    } catch {}
    for (const f of forms) {
      out.add(f);
      if (f.startsWith(`${home}/`)) out.add(`~/${f.slice(home.length + 1)}`);
    }
  }
  return [...out];
}

/**
 * Whether a command item names a path in one of `forms`: the folder itself or anything under it, anywhere in
 * the item (`--config=…`, `@…`, `-c …open('…')`, a percent-encoded `file://` URL), compared case folded and
 * compatibility-normalised (as macOS folders match: `ſ` is `s`, the Kelvin sign `k`) with repeated slashes
 * as one; and any absolute or `~/` path in it resolved first (`.` and `..` segments, links). A fast, early
 * refusal only: a path a command builds at run time is beyond it, and a clean taint pin covers the whole
 * pack anyway (../manifests/hash.ts `taintHash`).
 */
function pointsInto(item: string, forms: readonly string[]): boolean {
  const fold = (t: string) =>
    t
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\/{2,}/g, "/");
  const folded = forms.map(fold);
  const hit = (text: string) =>
    folded.some((l) => {
      for (let i = text.indexOf(l); i >= 0; i = text.indexOf(l, i + 1)) {
        const next = text[i + l.length];
        if (next === undefined || !/[a-z0-9._-]/.test(next)) return true;
      }
      return false;
    });
  let decoded = item;
  try {
    decoded = decodeURIComponent(item);
  } catch {}
  for (const text of new Set([item, decoded])) {
    if (hit(fold(text))) return true;
    for (const m of text
      .normalize("NFKC")
      .replace(/\/{2,}/g, "/")
      .matchAll(/(?:~\/|\/)[^\s'"`,;:=()@]*/g)) {
      const p = m[0];
      const abs = p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p);
      if (hit(`${fold(realish(abs))}/`)) return true;
    }
  }
  return false;
}

/** A path's real path, or its nearest existing parent's with the rest appended. */
function realish(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), p.slice(parent.length).replace(/^\//, ""));
  }
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

function* executables(dir: string, paths: Iterable<string>): Generator<string> {
  for (const p of paths) if (((lstatOf(join(dir, p))?.mode ?? 0) & 0o111) !== 0) yield p;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The owner's notice after a start's load (journey a.5); empty when nothing was configured or found. A
 * refused pack's reason quotes the pack (a file's name, a key, a YAML excerpt), and so do the docs' and the
 * index's notes (a header's YAML error, an unknown field, an audience's handle, a doc's ID): each goes in a
 * code block, written out and bounded, as an install refusal's notice does (./refusal-notice.ts `fenced`),
 * and a notice quoting any of it ends asking the owner not to bring its text to FUSHI.
 */
export function packNotice(load: PackLoad): string {
  const lines: string[] = [];
  if (load.packs.length > 0) {
    const tools = load.tools.length;
    const skills = load.skills.length;
    const docs = load.library.size;
    const alerts = load.packs.reduce((n, p) => n + p.alertSources, 0);
    const parts = [plural(tools, "tool"), plural(skills, "skill"), plural(docs, "doc")];
    if (alerts > 0) parts.push(plural(alerts, "alert source"));
    lines.push(
      `Packs loaded: ${load.packs.map((p) => `${p.name} ${p.version}`).join(", ")} (${parts.join(", ")}).`,
    );
  }
  for (const r of load.refused)
    lines.push(
      `Pack ${visibleName(r.name)} not loaded: FUSHI runs without it; fix it at the terminal and it loads by itself. The loader's reason, which can quote the pack:`,
      ...fenced(r.reason),
    );
  // One line each, written out (a name or a reason can hold a line break); the block bounds them all.
  const docs: string[] = [];
  if (load.refusedDocs.length > 0)
    docs.push(
      `${plural(load.refusedDocs.length, "doc")} not loaded: ${load.refusedDocs
        .slice(0, 10)
        .map((d) => `${visibleName(d.id)} (${visibleName(d.reason)})`)
        .join("; ")}${load.refusedDocs.length > 10 ? `; +${load.refusedDocs.length - 10} more` : ""}.`,
    );
  for (const d of load.docNotes.slice(0, 10)) docs.push(`${visibleName(d.id)}: ${visibleName(d.reason)}.`);
  if (load.unmatchedAudience.length > 0)
    docs.push(
      `${plural(load.unmatchedAudience.length, "audience names", "audiences name")} no allowlisted chat: ${load.unmatchedAudience
        .slice(0, 10)
        .map((u) => `${visibleName(u.id)} lists \`${visibleName(u.handle)}\``)
        .join("; ")}.`,
    );
  for (const n of load.indexNotes.slice(0, 5)) docs.push(`Index: ${visibleName(n)}.`);
  if (docs.length > 0)
    lines.push("The packs' knowledge docs, in lines that can quote them:", ...fenced(docs.join("\n")));
  if (load.refused.length > 0 || docs.length > 0) lines.push(NOTICE_NOT_TO_FUSHI);
  return lines.join("\n");
}

/**
 * The owner's one-time line for a pack whose `pack.yaml` doesn't say its `schemaVersion` (genericity plan
 * §4.4): it is read as version 1, today's format.
 */
export function unversionedPackLine(name: string): string {
  return `Pack ${name}: its pack.yaml has no \`schemaVersion\`, so FUSHI reads it as version 1, today's pack format. Add \`schemaVersion: 1\` to it to say so. FUSHI says this once.`;
}
