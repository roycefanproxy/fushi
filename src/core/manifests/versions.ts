// Program versions (owner decision 2026-12-01, CLI version drift): what a program's version probe printed,
// read as a version, and a pack's expected version range for it. Pure.
//
// A range is one or more comparator sets joined by `||`; a set is comparators joined by spaces, all of
// which must hold: `>=2.3 <3`, `^1.4.0`, `~2.3`, `2.3` (any 2.3.x), `=2.3.1`. Versions compare by their
// numbers only (a pre-release suffix is ignored); a missing part counts as 0, but a bare or `=` version
// matches every version that starts with its parts.

/** The most characters a recorded version keeps. */
export const VERSION_MAX = 80;

/** A version number in a probe's output: 2 to 4 dotted numbers, not glued to a digit or a dot before them. */
const NUMBER =
  /(?<![\d.])(\d{1,9}(?:\.\d{1,9}){1,3})(?![\d])(-(?:alpha|beta|rc|pre|dev|preview)[0-9A-Za-z.]*)?/gi;

/**
 * What comes right before a number that names it as the version: the word `version` (`version 1.2`,
 * `Version: v1.2`, `"version": "1.2"`), or a `v` that opens a word (`v1.2`, not `node-v26.1`).
 */
const LABEL = /(?:\bversion[\s:="']*v?|(?:^|[\s("'=:,])v)$/i;

/**
 * A number that is more likely part of a log line than a version: an IPv4 address (four groups of 1 to 3
 * digits, each at most 255) or a clock time's seconds (`10:00:00.123`, glued to `<digit>:` before it).
 */
function unlikely(n: string, before: string): boolean {
  const g = n.split(".");
  return (g.length === 4 && g.every((x) => x.length <= 3 && Number(x) <= 255)) || /\d:$/.test(before);
}

/**
 * What a version probe printed, as the version to record. With the pack's `versionPattern`: its capture
 * group in the first match, or undefined when nothing matches. Without it: the first number the word
 * `version` or a `v` names (`acme-cli version v0.1.3` → `0.1.3`, `git version 2.47.1` → `2.47.1`), else
 * the first version number that isn't an IPv4 address or a clock time (`go1.22.5` → `1.22.5`), else the
 * first that is (`tool 1.2.3.4`), else its first line (clipped); undefined when it printed nothing. A
 * CLI's SDK may log the machine's address before its version: that is never taken over a version (owner
 * decision 2026-12-01).
 */
export function versionOf(output: string, pattern?: string): string | undefined {
  if (pattern !== undefined) {
    const m = new RegExp(pattern, "mu").exec(output);
    const v = m?.[1]?.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
    return v ? v.slice(0, VERSION_MAX) : undefined;
  }
  let first: string | undefined;
  let fallback: string | undefined;
  for (const m of output.matchAll(NUMBER)) {
    const n = m[1] as string;
    const v = `${n}${m[2] ?? ""}`.slice(0, VERSION_MAX);
    const before = output.slice(Math.max(0, m.index - 40), m.index);
    if (LABEL.test(before)) return v;
    if (unlikely(n, before)) fallback ??= v;
    else first ??= v;
  }
  if (first !== undefined || fallback !== undefined) return first ?? fallback;
  const line = output
    .split(/\r?\n/)
    .map((l) => l.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim())
    .find((l) => l !== "");
  return line === undefined ? undefined : line.slice(0, VERSION_MAX);
}

/** Why `pattern` isn't a `versionPattern` (a regex, flags `mu`, one capture group); undefined if it is. */
export function versionPatternProblem(pattern: string): string | undefined {
  let groups: number;
  try {
    groups = (new RegExp(`${pattern}|`, "mu").exec("")?.length ?? 1) - 1;
  } catch {
    return "a regex that compiles";
  }
  return groups === 1 ? undefined : "a regex with exactly one capture group, the version";
}

/** A version's numbers (`2.47.1-rc1` → [2, 47, 1]); undefined when it holds none. */
export function versionNumbers(version: string): number[] | undefined {
  const m = /^(\d{1,9}(?:\.\d{1,9}){1,3})/.exec(version.trim());
  return m?.[1] ? m[1].split(".").map(Number) : undefined;
}

type Op = ">=" | ">" | "<=" | "<" | "=" | "^" | "~";
interface Comparator {
  op: Op;
  parts: number[];
}
export type VersionRange = Comparator[][];

const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?(\d{1,9}(?:\.\d{1,9}){0,3})$/;

/** A range's comparator sets; a reason when the text isn't a range. */
export function parseRange(text: string): { range: VersionRange } | { problem: string } {
  const sets = text.split("||").map((s) => s.trim());
  const range: VersionRange = [];
  for (const set of sets) {
    if (set === "") return { problem: "an empty alternative around ||" };
    const comparators: Comparator[] = [];
    for (const c of set.split(/\s+/)) {
      const m = COMPARATOR.exec(c);
      if (!m?.[2]) return { problem: `"${c}" isn't a comparator like >=2.3, <3, ^1.4.0, ~2.3 or 2.3` };
      comparators.push({ op: (m[1] ?? "=") as Op, parts: m[2].split(".").map(Number) });
    }
    range.push(comparators);
  }
  return { range };
}

/** -1, 0 or 1: `a` against `b`, missing parts counting as 0. */
function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

function holds(v: readonly number[], c: Comparator): boolean {
  const p = c.parts;
  switch (c.op) {
    case ">=":
      return compare(v, p) >= 0;
    case ">":
      return compare(v, p) > 0;
    case "<=":
      return compare(v, p) <= 0;
    case "<":
      return compare(v, p) < 0;
    case "=":
      return p.every((n, i) => (v[i] ?? 0) === n);
    case "~": {
      // ~1.2.3 and ~1.2: >=1.2.3 <1.3; ~1: >=1 <2.
      const upper = p.length >= 2 ? [p[0] ?? 0, (p[1] ?? 0) + 1] : [(p[0] ?? 0) + 1];
      return compare(v, p) >= 0 && compare(v, upper) < 0;
    }
    case "^": {
      // The first non-zero part may not change: ^1.2.3 <2, ^0.2.3 <0.3, ^0.0.3 <0.0.4.
      const nz = p.findIndex((n) => n !== 0);
      const at = nz < 0 ? p.length - 1 : nz;
      const upper = [...p.slice(0, at), (p[at] ?? 0) + 1];
      return compare(v, p) >= 0 && compare(v, upper) < 0;
    }
  }
}

/** Whether `version` is in `range`; undefined when the version has no numbers to compare. */
export function satisfies(version: string, range: VersionRange): boolean | undefined {
  const v = versionNumbers(version);
  if (!v) return undefined;
  return range.some((set) => set.every((c) => holds(v, c)));
}

/** How long `fushi doctor` warns about a program's change (CLI version drift). */
export const CHANGE_WARN_DAYS = 7;

/** Whether a change at `at` (ISO) is recent enough for `fushi doctor` to warn about it. */
export function recentChange(at: string, now: Date): boolean {
  const t = Date.parse(at);
  return Number.isFinite(t) && now.getTime() - t < CHANGE_WARN_DAYS * 86_400_000;
}

/** "from 2.3.1 to 2.4.0", or the file's hashes when the version didn't change or isn't known. */
export function changeWords(c: {
  fromVersion?: string | undefined;
  toVersion?: string | undefined;
  fromSha256: string;
  toSha256: string;
}): string {
  if (c.fromVersion !== undefined && c.toVersion !== undefined && c.fromVersion !== c.toVersion)
    return `from ${c.fromVersion} to ${c.toVersion}`;
  const v = c.toVersion ?? c.fromVersion;
  return `(its file ${c.fromSha256.slice(0, 12)} → ${c.toSha256.slice(0, 12)}, ${v !== undefined ? `version ${v}` : "version unknown"})`;
}
