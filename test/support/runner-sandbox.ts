// A manifest runner sandbox that sandboxes nothing, for tests of the runner's own logic (its argv, audit
// rows, retries, write-scope checks) on every platform. Not in ./sandbox.ts: importing that one runs its
// probes of the machine.
import type { PrepareOptions, RunnerSandbox } from "../../src/core/manifests/index.ts";

/**
 * A pass-through `RunnerSandbox`: each call runs as the runner built it (or as `argv`, when given), with `env`
 * added (what a real sandbox sets: its proxy's variables), and `finish` reports `denied` as the hosts it
 * refused. `kind` is "test" unless given. `writeScopes`: it claims to enforce a write scope, so the runner runs
 * a scoped call instead of refusing it. `seen` hears each call as the runner asks to prepare it.
 */
export function passSandbox(
  o: {
    kind?: string;
    writeScopes?: boolean;
    env?: Record<string, string>;
    denied?: string[];
    argv?: readonly string[];
    seen?: (argv: readonly string[], hosts: readonly string[], options: PrepareOptions | undefined) => void;
  } = {},
): RunnerSandbox {
  return {
    kind: o.kind ?? "test",
    ...(o.writeScopes ? { writeScopes: true } : {}),
    prepare: async (argv, hosts, options) => {
      o.seen?.(argv, hosts, options);
      return {
        argv: [...(o.argv ?? argv)],
        env: o.env ?? {},
        finish: async () => ({ denied: o.denied ?? [] }),
      };
    },
  };
}
