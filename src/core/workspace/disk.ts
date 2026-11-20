// The disk guard (T12, walkthrough coding.md journey g, Q3): one free-space floor on the volumes the coding
// worktrees and FUSHI's repo clones (repo-clones.md journey f) live on. Below `diskPauseGiB` free, new coding work pauses (running coding turns interrupted,
// new turns queued, no new worktree); it resumes once every volume is back at `diskResumeGiB` (hysteresis).
// No per-session scratch cap.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";

export const GIB = 1024 ** 3;

/** Free bytes on the volume holding `path` (its nearest existing folder). */
export type FreeSpace = (path: string) => number | undefined;

export const statfsFree: FreeSpace = (path) => {
  let p = path;
  for (let i = 0; i < 64; i++) {
    try {
      const s = statfsSync(p);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      const up = dirname(p);
      if (up === p) return undefined;
      p = up;
    }
  }
  return undefined;
};

export interface DiskVerdict {
  /** Pause new coding work now. */
  paused: boolean;
  /** `paused` differs from the last check. */
  changed: boolean;
  /** The lowest free space seen, in bytes, and the folder it was measured at. */
  freeBytes: number | undefined;
  where: string | undefined;
}

export class DiskGuard {
  readonly #free: FreeSpace;
  readonly #limits: () => { diskPauseGiB: number; diskResumeGiB: number };
  #paused = false;

  constructor(o: { free?: FreeSpace; limits: () => { diskPauseGiB: number; diskResumeGiB: number } }) {
    this.#free = o.free ?? statfsFree;
    this.#limits = o.limits;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** The floor and the resume mark now, in GiB (a first clone starts at the resume mark plus its size). */
  limitsGiB(): { pause: number; resume: number } {
    const l = this.#limits();
    return { pause: l.diskPauseGiB, resume: l.diskResumeGiB };
  }

  /** Checks the volumes of `paths` (worktree folders); the floor and its hysteresis decide. */
  check(paths: readonly string[]): DiskVerdict {
    let low: { bytes: number; where: string } | undefined;
    for (const p of new Set(paths)) {
      const b = this.#free(p);
      if (b !== undefined && (!low || b < low.bytes)) low = { bytes: b, where: p };
    }
    const l = this.#limits();
    const before = this.#paused;
    if (low) {
      if (!this.#paused && low.bytes < l.diskPauseGiB * GIB) this.#paused = true;
      else if (this.#paused && low.bytes >= l.diskResumeGiB * GIB) this.#paused = false;
    } else this.#paused = false;
    return {
      paused: this.#paused,
      changed: before !== this.#paused,
      freeBytes: low?.bytes,
      where: low?.where,
    };
  }
}

export const gib = (bytes: number | undefined): string =>
  bytes === undefined ? "?" : `${Math.floor(bytes / GIB)} GiB`;
