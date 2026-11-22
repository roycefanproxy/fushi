// What `fushi init` (./init.ts) runs on, apart so the command's context (./context.ts) can carry a test's own
// without an import cycle: the module map's adapters, the machine, the install step, the owner's code and
// the timeouts.
import type { AdapterModule } from "../core/adapter/contract.ts";
import type { RunResult } from "./launchd.ts";

/** The machine init looks at; tests replace all of it. */
export interface InitSystem {
  platform: NodeJS.Platform;
  /** `process.versions.node`. */
  nodeVersion: string;
  /** A program's absolute path, from PATH and the usual folders; undefined when it isn't there. */
  find(program: string): string | undefined;
  /** argv only, never a shell; `set` is added to the child's basic environment. */
  run(argv: readonly string[], o?: { set?: Record<string, string>; timeoutMs?: number }): Promise<RunResult>;
  /** Free bytes on the volume holding `path`. */
  freeBytes(path: string): number | undefined;
}

/** The adapters init may set up: the module map's, as fushid's entry point gives them. */
export interface InitModules {
  adapters: Readonly<Record<string, AdapterModule>>;
  defaultAdapter?: string;
}

export interface InitDeps {
  modules: InitModules;
  system: InitSystem;
  /** The last step, `fushi install` (`--yes` when init has it). */
  install(yes: boolean): Promise<number>;
  /** The code the owner sends the bot. */
  code(): string;
  /** How long the owner lookup waits for the DM. */
  lookupMs: number;
  /** How long the credentials check waits. */
  verifyMs: number;
}
