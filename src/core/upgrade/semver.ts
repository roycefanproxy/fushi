// Release tags' semver (upgrade walkthrough §2.3): `vMAJOR.MINOR.PATCH`, a pre-release only when pinned.
export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre?: string;
}

const SEMVER = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(tag: string): Semver | undefined {
  const m = tag.match(SEMVER);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    ...(m[4] ? { pre: m[4] } : {}),
  };
}

/** Semver order: a pre-release sorts below its release. */
export function compareSemver(a: Semver, b: Semver): number {
  for (const k of ["major", "minor", "patch"] as const) if (a[k] !== b[k]) return a[k] - b[k];
  if (a.pre === b.pre) return 0;
  if (a.pre === undefined) return 1;
  if (b.pre === undefined) return -1;
  return a.pre.localeCompare(b.pre, "en", { numeric: true });
}
