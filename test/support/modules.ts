// The module map's facts tests use where they don't compose their own map: the adapter names an internal ID
// may carry and the names no child process is passed, as the built-in map (src/daemon/modules.ts) gives them.
// A test's own map takes its parts from ./fake-modules.ts, which loads no Lark code.
import { larkModule } from "../../src/adapters/lark/index.ts";
import { neverPassedFor } from "../../src/core/process/envshape.ts";

/** The built-in map's adapter names (the prefixes an ID in a test's ACL may carry). */
export const LARK_ADAPTERS: readonly string[] = [larkModule.name];

/** The built-in map's never-passed names: FUSHI's own and the Lark module's. */
export const LARK_NEVER: readonly RegExp[] = neverPassedFor([larkModule]);

/** Both, as SessionManagerOptions takes them. */
export const LARK_SESSIONS = { adapters: LARK_ADAPTERS, neverPassed: LARK_NEVER } as const;
