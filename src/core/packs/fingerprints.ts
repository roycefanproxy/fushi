// CLI fingerprints (skills and packs, owner decision 2026-11-14): the programs tool manifests run as
// `command[0]` (the credentialed CLIs on PATH, interpreters) are hashed when the packs load. When one changes,
// the owner is told once in the DM, naming the tools that run it. Nothing is ever blocked: it is the same
// supply-chain view one level below the pinned sources.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { ToolSpec } from "../manifests/schema.ts";
import { type Db, fingerprint, recordFingerprint } from "../registry/index.ts";

/** Where `program` resolves on `path` (a bare name), or the program itself (absolute); real path. */
export function resolveProgram(program: string, path: string | undefined): string | undefined {
  const candidates = isAbsolute(program)
    ? [program]
    : program.includes("/")
      ? []
      : (path ?? "")
          .split(delimiter)
          .filter((d) => d !== "")
          .map((d) => join(d, program));
  for (const c of candidates) {
    try {
      const st = statSync(c);
      if (st.isFile() && (st.mode & 0o111) !== 0) return realpathSync(c);
    } catch {}
  }
  return undefined;
}

export interface FingerprintChange {
  program: string;
  path: string;
  before: string;
  after: string;
  tools: string[];
}

export interface ToolFingerprintsOptions {
  db: Db;
  audit: {
    write(row: { actor: string; kind: string; decision: string; refs?: Record<string, unknown> }): void;
  };
  /** The owner's DM (one line per change). */
  notify: (text: string) => void;
  /** fushid's PATH (tools resolve their program on it). */
  path?: () => string | undefined;
  now?: () => Date;
}

/** Records each manifest program's sha256 and tells the owner, once, when one changed. */
export class ToolFingerprints {
  readonly #o: ToolFingerprintsOptions;

  constructor(o: ToolFingerprintsOptions) {
    this.#o = o;
  }

  check(tools: readonly ToolSpec[]): FingerprintChange[] {
    const byProgram = new Map<string, string[]>();
    for (const t of tools) {
      const p = t.command[0];
      if (p) byProgram.set(p, [...(byProgram.get(p) ?? []), t.name]);
    }
    const now = this.#o.now?.() ?? new Date();
    const changes: FingerprintChange[] = [];
    for (const [program, names] of byProgram) {
      const path = resolveProgram(program, this.#o.path?.() ?? process.env.PATH);
      if (!path) continue;
      let sha: string;
      try {
        sha = createHash("sha256").update(readFileSync(path)).digest("hex");
      } catch {
        continue;
      }
      const was = fingerprint(this.#o.db, program);
      if (!was) {
        recordFingerprint(this.#o.db, { program, path, sha256: sha, at: now });
        this.#o.audit.write({
          actor: "fushid",
          kind: "tools.fingerprint",
          decision: "recorded",
          refs: { program, path, sha256: sha },
        });
        continue;
      }
      if (was.sha256 === sha && was.path === path) continue;
      const notify = was.notifiedSha !== sha;
      recordFingerprint(this.#o.db, {
        program,
        path,
        sha256: sha,
        at: now,
        ...(notify ? { notifiedSha: sha } : {}),
      });
      this.#o.audit.write({
        actor: "fushid",
        kind: "tools.fingerprint",
        decision: "changed",
        refs: { program, path, before: was.sha256, after: sha, tools: names },
      });
      if (!notify) continue;
      const change = { program, path, before: was.sha256, after: sha, tools: [...names].sort() };
      changes.push(change);
      this.#o.notify(
        `\`${program}\` changed (${path}, ${was.sha256.slice(0, 12)} → ${sha.slice(0, 12)}). Tools that run it: ${change.tools.join(", ")}. Nothing is blocked; check the upgrade was yours.`,
      );
    }
    return changes;
  }
}
