// The built-in module map (genericity §4.0): the one file that imports the chat adapters and the runtime by
// name. fushid's entry point passes it to compose; tests pass their own map (a fake adapter, a scripted
// runtime) and never this one's fakes, so nothing in production selects a test double.
import { larkModule } from "../adapters/lark/index.ts";
import { claudeModule } from "../runtimes/claude/index.ts";
import type { Modules } from "./adapters.ts";

export const BUILT_IN: Modules = {
  adapters: { lark: larkModule },
  // A config.yaml without `adapter:` runs on it, as every install did before the key existed.
  defaultAdapter: "lark",
  runtime: claudeModule,
};
