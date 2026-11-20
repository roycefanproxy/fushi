// The skills report as text (skills and packs): `/fushi skills` in the DM and `fushi skills` at the terminal
// print the same lines. No imports: the `fushi` command uses it without the core.
export interface SkillsStatus {
  kinds: Array<{
    kind: string;
    skills: Array<{ name: string; from: string; loaded: boolean; reason?: string | undefined }>;
  }>;
  sources: Array<{ id: string; pin?: string | undefined }>;
  pending: Array<{
    offerId: string;
    source: string;
    from?: string | undefined;
    to: string;
    flags: string[];
    at: string;
  }>;
  /** Why the lock file on disk isn't the lock in force. */
  lockInvalid?: string | undefined;
}

/** The status as chat lines. */
export function skillsLines(s: SkillsStatus, sourceLines: readonly string[] = []): string[] {
  const lines: string[] = [];
  if (s.lockInvalid)
    lines.push(`lock.yaml doesn't parse, so the last good lock stays in force: ${s.lockInvalid}`);
  for (const k of s.kinds) {
    if (k.kind === "group") {
      lines.push("**group**: no skills (typed tools are their only power)");
      continue;
    }
    if (k.skills.length === 0) {
      lines.push(`**${k.kind}**: no skills`);
      continue;
    }
    lines.push(`**${k.kind}**:`);
    for (const sk of k.skills)
      lines.push(`- ${sk.name} · ${sk.from}${sk.loaded ? "" : ` · not loaded: ${sk.reason ?? "missing"}`}`);
  }
  if (sourceLines.length > 0) lines.push("**Sources**:", ...sourceLines);
  if (s.pending.length > 0) {
    lines.push("**Updates waiting** (their cards are in this DM):");
    for (const p of s.pending)
      lines.push(
        `- ${p.source}: ${p.from ? p.from.slice(0, 12) : "unpinned"} → ${p.to.slice(0, 12)}${p.flags.length > 0 ? ` · ${p.flags.join(" · ")}` : ""}`,
      );
  } else lines.push("No updates waiting.");
  return lines;
}
