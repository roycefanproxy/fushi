// What `fushi env` and `/fushi env` show of the sessions' environment (T16 Q7): names and reasons, never a
// value. Pure, so the `fushi` command can format the protocol's `daemon.env` result with it.

export interface Dropped {
  name: string;
  reason: string;
}

export interface EnvReport {
  shell: string;
  capturedAt?: string | undefined;
  error?: string | undefined;
  profiles: { owner: string[]; coding: string[]; group: string[] };
  dropped: Dropped[];
}

/** The report as lines (`fushi env`, `/fushi env`): names and reasons, never a value. */
export function envReportLines(r: EnvReport, now: Date = new Date()): string[] {
  const lines: string[] = [];
  const when = r.capturedAt ? `captured ${ago(r.capturedAt, now)}` : "not captured yet";
  lines.push(`Shell: ${r.shell} (${when})${r.error ? `; last try failed: ${r.error}` : ""}`);
  const list = (names: readonly string[]) => (names.length > 0 ? names.join(", ") : "none");
  lines.push(`Owner sessions get ${r.profiles.owner.length}: ${list(r.profiles.owner)}`);
  lines.push(`Coding sessions get ${r.profiles.coding.length}: ${list(r.profiles.coding)}`);
  lines.push(`Group sessions get fushid's basics only: ${list(r.profiles.group)}`);
  if (r.dropped.length === 0) lines.push("Dropped: none");
  else {
    lines.push(`Dropped ${r.dropped.length}:`);
    for (const d of r.dropped) lines.push(`- ${d.name}: ${d.reason}`);
  }
  lines.push(
    "Change it in config.yaml: process.env.include / exclude, process.path, process.shell (read live).",
  );
  return lines;
}

function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}
