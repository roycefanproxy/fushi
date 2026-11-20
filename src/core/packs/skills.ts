// Pack skills into owner sessions (T14, Q2): owner sessions load skills from the persona's
// `.claude/skills/` (project settings), so at start fushid links each loaded pack's skill folder there. A
// link is fushid's when it points into a packs folder; those that no longer match a loaded skill are
// removed. A hand-copied skill (a real folder, or a link elsewhere) with the same name wins.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface SkillLinks {
  linked: string[];
  kept: string[];
  removed: string[];
  /** Pack skills a hand-copied skill of the same name shadows. */
  shadowed: string[];
}

function within(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => {
    const rel = relative(resolve(r), path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/** Makes `skillsDir` hold a link for every pack skill and no stale fushid link. */
export function linkSkills(
  skillsDir: string,
  skills: ReadonlyArray<{ name: string; dir: string }>,
  packRoots: readonly string[],
): SkillLinks {
  mkdirSync(skillsDir, { recursive: true });
  const want = new Map(skills.map((s) => [s.name, resolve(s.dir)]));
  const out: SkillLinks = { linked: [], kept: [], removed: [], shadowed: [] };
  for (const name of readdirSync(skillsDir)) {
    const p = join(skillsDir, name);
    const st = lstatSync(p);
    if (!st.isSymbolicLink()) continue;
    const target = resolve(dirname(p), readlinkSync(p));
    if (!within(target, packRoots)) continue;
    if (want.get(name) === target) continue;
    unlinkSync(p);
    out.removed.push(name);
  }
  for (const [name, dir] of want) {
    const p = join(skillsDir, name);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {}
    // A link whose target is gone (live bug: a link into a removed checkout) is fushid's to replace.
    if (st?.isSymbolicLink() && !existsSync(p)) {
      unlinkSync(p);
      out.removed.push(name);
      st = undefined;
    }
    if (!st) {
      symlinkSync(dir, p, "dir");
      out.linked.push(name);
    } else if (st.isSymbolicLink() && resolve(dirname(p), readlinkSync(p)) === dir) out.kept.push(name);
    else out.shadowed.push(name);
  }
  return out;
}
