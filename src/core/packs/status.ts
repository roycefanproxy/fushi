// `/fushi skills` (DM) and `fushi skills` (the console's `daemon.skills`): per session kind, the skills the
// lock gives it and where each comes from (source@commit, a pack, the repo's own at the session's base
// commit), the sources with their pins, and the updates waiting for the owner.
import { type Lock, parseSkillEntry, skillsFor } from "./lock.ts";
import type { SkillsStatus } from "./report.ts";
import type { SkillSets } from "./skillsets.ts";
import type { SkillSources } from "./updates.ts";

export { type SkillsStatus, skillsLines } from "./report.ts";

/** The kinds whose skill lists `/fushi skills` shows: owner, each coding repo the lock or registry names. */
export function listedKinds(lock: Lock, codingRepos: readonly string[]): string[] {
  const coding = new Set([
    ...codingRepos.map((r) => `coding/${r}`),
    ...Object.keys(lock.skills).filter((k) => k.startsWith("coding/")),
  ]);
  return ["owner", ...[...coding].sort(), "group"];
}

export interface SkillsStatusInput {
  lock: Lock;
  lockInvalid?: string;
  packSkills: readonly string[];
  sets: Pick<SkillSets, "snapshot">;
  sources?: Pick<SkillSources, "pending">;
  codingRepos: readonly string[];
  /** Per kind, the skills it could have and doesn't (./manage.ts `offCounts`). */
  off?: Array<{ kind: string; count: number }>;
}

export function skillsStatus(i: SkillsStatusInput): SkillsStatus {
  const kinds: SkillsStatus["kinds"] = [];
  for (const kind of listedKinds(i.lock, i.codingRepos)) {
    const skills: SkillsStatus["kinds"][number]["skills"] = [];
    for (const entry of skillsFor(i.lock, kind as "owner" | "group" | `coding/${string}`, i.packSkills)) {
      const ref = parseSkillEntry(entry);
      if (ref.source === undefined) {
        if (kind === "owner") {
          const loaded = i.packSkills.includes(ref.name);
          skills.push({
            name: ref.name,
            from: "a pack",
            loaded,
            ...(loaded ? {} : { reason: "no loaded pack has it" }),
          });
        } else
          skills.push({
            name: ref.name,
            from: "the repo's own, at each session's base commit",
            loaded: true,
          });
        continue;
      }
      const pin = i.lock.pins.get(ref.source);
      const snap = pin ? i.sets.snapshot(ref.source, pin) : undefined;
      const from = `${ref.source}@${pin ? pin.slice(0, 12) : "unpinned"}`;
      if (!snap) skills.push({ name: ref.name, from, loaded: false, reason: "snapshot not written yet" });
      else if (!(ref.name in snap.skills))
        skills.push({ name: ref.name, from, loaded: false, reason: "not in that commit" });
      else skills.push({ name: ref.name, from, loaded: true });
    }
    kinds.push({ kind, skills });
  }
  return {
    kinds,
    sources: [...i.lock.pins].map(([id, pin]) => ({ id, pin })),
    pending: (i.sources?.pending() ?? []).map((o) => ({
      offerId: o.offerId,
      source: o.sourceId,
      ...(o.fromCommit ? { from: o.fromCommit } : {}),
      to: o.toCommit,
      flags: o.summary.flags,
      at: o.createdAt,
    })),
    ...(i.lockInvalid ? { lockInvalid: i.lockInvalid } : {}),
    ...(i.off ? { off: i.off } : {}),
  };
}
