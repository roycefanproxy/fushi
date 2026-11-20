// The parts of a test's own module map: a fake chat adapter under any prefix, a scripted runtime. Nothing
// here loads the Lark adapter (test/compose-second-adapter.test.ts checks it).
import { FakeAdapter, type FakeAdapterOptions } from "../../src/adapters/fake/index.ts";
import type { AdapterCreateOptions, AdapterModule } from "../../src/core/adapter/contract.ts";
import type { RuntimeModule } from "../../src/core/runtime/module.ts";
import { type Script, ScriptedRuntime } from "./scripted-runtime.ts";

/** A test's own chat adapter module: a FakeAdapter under `prefix`, every one it made kept for the test. */
export interface FakeModule extends AdapterModule {
  readonly made: Array<{ adapter: FakeAdapter; options: AdapterCreateOptions }>;
}

export function fakeAdapterModule(
  prefix: string,
  o: {
    requiredSecrets?: readonly string[];
    secretEnvPatterns?: readonly RegExp[];
    /** The fake platform's limits (`fits`) and its renderer's extra detectors. */
    limits?: FakeAdapterOptions["limits"];
    detectors?: FakeAdapterOptions["detectors"];
  } = {},
): FakeModule {
  const made: FakeModule["made"] = [];
  return {
    name: prefix,
    requiredSecrets: o.requiredSecrets ?? [],
    secretEnvPatterns: o.secretEnvPatterns ?? [],
    made,
    create: (options) => {
      const adapter = new FakeAdapter({
        prefix,
        store: options.store,
        sink: options.sink,
        link: options.link,
        ...(o.limits ? { limits: o.limits } : {}),
        ...(o.detectors ? { detectors: o.detectors } : {}),
      });
      made.push({ adapter, options });
      return adapter;
    },
  };
}

/** A route model that answers nothing (the router falls back to its rules), and never reaches a model. */
export const silentRouteModel = {
  decide: async () => ({ ok: false as const, reason: "error" as const, ms: 0 }),
};

/** A runtime module on a scripted runtime: no SDK, no process, no model. */
export function scriptedRuntimeModule(script: Script): RuntimeModule & { runtime: ScriptedRuntime } {
  const runtime = new ScriptedRuntime(script);
  return {
    name: "scripted",
    runtime,
    sessions: () => runtime,
    routeModel: () => silentRouteModel,
    stickerModel: () => ({ describe: async () => ({ ok: false, reason: "error", ms: 0 }) }),
    judge: () => ({ model: "none", judge: async () => ({ ok: false, reason: "error", ms: 0 }) }),
    routerModel: "none",
  };
}
