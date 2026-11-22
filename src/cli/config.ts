// `fushi config migrate [--dry-run]` (genericity plan §5.1): the persona's config.yaml and acl.yaml rewritten
// in place to the current shape (src/core/config/migrate.ts), each with a timestamped backup beside it. It
// works on the files, not through the socket, so it runs with fushid up or down: a running fushid reads the
// rewritten files live, and they mean what they meant. Refused while an upgrade is on trial.
import { resolvePaths } from "../core/config/load.ts";
import {
  applyPlan,
  type FilePlan,
  planMigration,
  unifiedDiff,
  upgradeGuard,
} from "../core/config/migrate.ts";
import type { Args } from "./commands.ts";
import type { Env } from "./context.ts";
import { Exit, tilde } from "./format.ts";

const said = (p: FilePlan): string => p.changes.join("; ");

export function configMigrate(env: Env, a: Args): number {
  const io = env.io;
  const rt = env.runtime;
  if (!rt) throw new Exit(1, "fushi config migrate: no runtime home to read");
  const paths = resolvePaths(rt.home, rt.persona);
  const dry = a.flags.has("--dry-run");
  const plans = planMigration(paths);
  const refused = plans.filter((p) => p.state === "refused");
  for (const p of refused) io.err(`${p.refusal}. Nothing written.`);
  if (refused.length > 0) return 1;
  const todo = plans.filter((p) => p.state === "changes");
  for (const p of plans) {
    if (p.state === "missing") io.out(`${p.name}: not there (${tilde(p.file)}), nothing to migrate`);
    if (p.state === "current") io.out(`${p.name}: already the current shape, nothing to change`);
  }
  if (todo.length === 0) return 0;
  const guard = upgradeGuard(rt.home);
  if (dry) {
    for (const p of todo) {
      io.out(`${p.name} would change: ${said(p)}`);
      for (const l of unifiedDiff(
        p.before ?? "",
        p.after ?? "",
        tilde(p.file),
        `${tilde(p.file)} (migrated)`,
      ))
        io.out(l);
    }
    io.out(
      guard
        ? `Dry run: nothing written. Writing is refused now: ${guard}.`
        : "Dry run: nothing written. Without --dry-run, each file is written with a backup beside it.",
    );
    return 0;
  }
  if (guard) throw new Exit(1, `Not now: ${guard}. Nothing written.`);
  const now = io.now();
  for (const p of todo) {
    let backup: string;
    try {
      backup = applyPlan(p, now);
    } catch (err) {
      throw new Exit(1, (err as Error).message);
    }
    io.out(`${p.name} rewritten: ${said(p)}. Backup: ${tilde(backup)}`);
  }
  io.out(
    "A running fushid reads them live. A release from before config schema versions refuses these files: before going back to one, put each backup back over its file.",
  );
  return 0;
}
