// A session's skills (skills and packs): the explicit list fushid builds from the lock for each session
// kind, the local plugins it loads (pinned snapshots), and the check after start that the session loaded
// exactly that. Skills grant no power: they are instructions; typed tools are the only power for group and
// coding sessions, and group sessions get no skills at all.
//
// The Agent SDK (0.3.318, probed 2026-11-15) loads a local plugin's listed skill folders and names them
// `<plugin>:<folder>`; `Options.skills` filters what the model is offered and what the Skill tool runs (a
// bare name matches `<plugin>:<name>` too, so fushid always passes the qualified one). `supportedCommands()`
// still lists every skill of every loaded plugin: the model-visible set is read from `getContextUsage()`.
import { readdirSync } from "node:fs";
import type { SessionProfile } from "../registry/index.ts";
import { profileDef } from "../sessions/profile-registry.ts";
import { type Lock, parseSkillEntry, type SkillKind, skillsFor } from "./lock.ts";
import {
  readSnapshot,
  type SnapshotInfo,
  snapshotInstructions,
  sourceSnapshotDir,
  verifySnapshot,
} from "./sources.ts";

/** Claude Code's own subagents, as `supportedAgents()` lists them; the guard knows only some of them. */
export const CLI_AGENTS: ReadonlySet<string> = new Set([
  "claude",
  "general-purpose",
  "Explore",
  "Plan",
  "statusline-setup",
  "claude-code-guide",
  "web-fetch",
]);

export interface SkillSet {
  kind: SkillKind;
  /** `Options.skills`: exactly the names the model may be offered. */
  skills: string[];
  /** `Options.plugins` (local paths): the snapshots those skills come from. */
  plugins: string[];
  /** Every skill the loaded plugins and the persona's skills folder hold (they show as commands). */
  commands: string[];
  /** Lock entries that aren't loaded, and why (a source not pinned or not materialised, a missing skill). */
  absent: Array<{ entry: string; reason: string }>;
  /** The sources in use, for the card and `/fushi skills`. */
  sources: Array<{ id: string; commit: string }>;
  /** A coding session's repo instructions (its CLAUDE.md / AGENTS.md at the base commit). */
  instructions?: string;
  /** The repo snapshot's base commit (coding). */
  base?: string;
}

export interface SkillSetsOptions {
  lock: () => Lock;
  sourcesDir: string;
  /** Skill names the loaded packs link into the persona's skills folder. */
  packSkills: () => readonly string[];
  /** The persona's `.claude/skills`: anything there shows as a command in owner sessions. */
  personaSkillsDir?: string;
  /** A coding session's repo snapshot at its base commit (undefined when there is none). */
  repoSnapshot?: (repoId: string, base: string) => SnapshotInfo | undefined;
  /** A snapshot whose files changed after it was written. */
  tampered?: (info: SnapshotInfo) => void;
}

/** The skills lock's kind a profile's session reads (`keys.lock`; a coding session's names its repo). */
export function kindOf(profile: SessionProfile, repoId?: string): SkillKind {
  const kind = profileDef(profile).keys.lock;
  if (kind === "coding") return `coding/${repoId ?? ""}`;
  return kind;
}

/** Builds each session's skill set from the lock in force; snapshots are read, never written, here. */
export class SkillSets {
  readonly #o: SkillSetsOptions;
  /** Snapshot folders checked this run: immutable, so checked once. */
  readonly #verified = new Map<string, boolean>();

  constructor(o: SkillSetsOptions) {
    this.#o = o;
  }

  /** The snapshot of a pinned source, when it's there and whole. */
  snapshot(id: string, commit: string): SnapshotInfo | undefined {
    const info = readSnapshot(sourceSnapshotDir(this.#o.sourcesDir, id, commit));
    return info && this.#check(info) ? info : undefined;
  }

  #check(info: SnapshotInfo): boolean {
    let ok = this.#verified.get(info.dir);
    if (ok === undefined) {
      ok = verifySnapshot(info);
      this.#verified.set(info.dir, ok);
      if (!ok) this.#o.tampered?.(info);
    }
    return ok;
  }

  forSession(i: { profile: SessionProfile; repoId?: string; base?: string }): SkillSet {
    const kind = kindOf(i.profile, i.repoId);
    const set: SkillSet = { kind, skills: [], plugins: [], commands: [], absent: [], sources: [] };
    // Where the profile's skills come from (./profile-registry.ts `skills`).
    const from = profileDef(i.profile).skills;
    // None for `none`, and for a source this doesn't know.
    if (from !== "packs" && from !== "repo") return set;
    const lock = this.#o.lock();
    const packSkills = this.#o.packSkills();
    const plugins = new Map<string, SnapshotInfo>();
    let repo: SnapshotInfo | undefined;
    if (from === "repo" && i.repoId && i.base) {
      repo = this.#o.repoSnapshot?.(i.repoId, i.base);
      if (repo && !this.#check(repo)) repo = undefined;
      if (repo) {
        const text = snapshotInstructions(repo);
        if (text !== "") set.instructions = text;
        set.base = i.base;
      }
    }
    for (const entry of skillsFor(lock, kind, packSkills)) {
      const ref = parseSkillEntry(entry);
      if (ref.source === undefined) {
        if (from === "packs") {
          if (packSkills.includes(ref.name)) set.skills.push(ref.name);
          else set.absent.push({ entry, reason: "no loaded pack has this skill" });
        } else if (!repo)
          set.absent.push({ entry, reason: "the repo has no skills snapshot at the base commit" });
        else if (ref.name in repo.skills) {
          plugins.set(repo.dir, repo);
          set.skills.push(`${repo.plugin}:${ref.name}`);
        } else set.absent.push({ entry, reason: `not in the repo's skills at ${i.base?.slice(0, 12)}` });
        continue;
      }
      const commit = lock.pins.get(ref.source);
      if (!commit) {
        set.absent.push({ entry, reason: `source ${ref.source} has no pin` });
        continue;
      }
      const snap = this.snapshot(ref.source, commit);
      if (!snap) {
        set.absent.push({ entry, reason: `${ref.source}@${commit.slice(0, 12)} isn't materialised` });
        continue;
      }
      if (!(ref.name in snap.skills)) {
        set.absent.push({ entry, reason: `no skill ${ref.name} in ${ref.source}@${commit.slice(0, 12)}` });
        continue;
      }
      plugins.set(snap.dir, snap);
      set.skills.push(`${snap.plugin}:${ref.name}`);
    }
    for (const snap of plugins.values()) {
      set.plugins.push(snap.dir);
      for (const name of Object.keys(snap.skills)) set.commands.push(`${snap.plugin}:${name}`);
      if (snap !== repo) set.sources.push({ id: snap.id, commit: snap.commit });
    }
    if (from === "packs") {
      set.commands.push(...packSkills);
      if (this.#o.personaSkillsDir) set.commands.push(...folderNames(this.#o.personaSkillsDir));
    }
    set.commands = [...new Set(set.commands)].sort();
    return set;
  }
}

function folderNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => !n.startsWith("."));
  } catch {
    return [];
  }
}

/** What a started session reports about itself. */
export interface LoadedReport {
  /** The skills offered to the model (`getContextUsage().skills.skillFrontmatter[].name`). */
  visible: readonly string[];
  /** `supportedCommands()` that aren't Claude Code's own (`builtin` unset). */
  commands: readonly string[];
  /** `supportedAgents()` names. */
  agents: readonly string[];
}

/**
 * The difference between what the session loaded and what fushid expects: the model sees exactly the
 * set's skills, every non-built-in command is a skill fushid loaded, and every subagent is Claude Code's
 * own or one of the profile's. Empty when they match.
 */
export function compareLoaded(
  set: Pick<SkillSet, "skills" | "commands">,
  loaded: LoadedReport,
  profileAgents: readonly string[],
): string[] {
  const problems: string[] = [];
  const want = new Set(set.skills);
  const seen = new Set(loaded.visible);
  const extra = [...seen].filter((s) => !want.has(s)).sort();
  const missing = [...want].filter((s) => !seen.has(s)).sort();
  if (extra.length > 0) problems.push(`skills not in the lock: ${extra.slice(0, 10).join(", ")}`);
  if (missing.length > 0)
    problems.push(`skills the lock lists that didn't load: ${missing.slice(0, 10).join(", ")}`);
  const known = new Set(set.commands);
  // A skill declares its own name, which can differ from its folder (live: folder `android-unit-testing`,
  // name `android-imsdk-unit-testing`): any command of a snapshot plugin fushid loaded is its own.
  const plugins = new Set(set.commands.flatMap((c) => (c.includes(":") ? [c.split(":")[0] as string] : [])));
  const cmds = [...new Set(loaded.commands)]
    .filter((c) => !known.has(c) && !(c.includes(":") && plugins.has(c.split(":")[0] as string)))
    .sort();
  if (cmds.length > 0) problems.push(`commands from outside the snapshots: ${cmds.slice(0, 10).join(", ")}`);
  const agentsOk = new Set([...CLI_AGENTS, ...profileAgents]);
  const agents = [...new Set(loaded.agents)].filter((a) => !agentsOk.has(a)).sort();
  if (agents.length > 0) problems.push(`subagents fushid doesn't know: ${agents.slice(0, 10).join(", ")}`);
  return problems;
}
