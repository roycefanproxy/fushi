// The static module map fushid is composed from (genericity §4.0): the chat adapters by name and the agent
// runtime. fushid's entry point passes the built-in one (./modules.ts); tests pass their own. There's no
// loader and no global registry: what isn't in the map can't run. One adapter is active per install, picked
// by config.yaml's `adapter:` (the map's default when absent).
import type { AdapterModule } from "../core/adapter/contract.ts";
import { type Paths, parseFile } from "../core/config/load.ts";
import { PersonaConfig } from "../core/config/schema.ts";
import { neverPassedFor } from "../core/process/envshape.ts";
import type { RuntimeModule } from "../core/runtime/module.ts";

export interface Modules {
  /** The chat adapters by name: each module's `name` (its internal-ID prefix) equals its key. */
  adapters: Readonly<Record<string, AdapterModule>>;
  /** The adapter a persona config without `adapter:` runs on; absent, the map's only adapter. */
  defaultAdapter?: string;
  /** The agent runtime (one per build; not a config key). */
  runtime: RuntimeModule;
}

/** The adapter prefixes an internal ID may carry: every name in the map. */
export function adapterNames(m: Modules): string[] {
  return Object.keys(m.adapters);
}

/** Names never passed to a child process: FUSHI's own and every adapter module's, whichever is active. */
export function neverPassedOf(m: Modules): RegExp[] {
  return neverPassedFor(Object.values(m.adapters));
}

export type AdapterPick = { ok: true; module: AdapterModule } | { ok: false; reason: string };

/** The adapter a start runs on: `configured` (config.yaml's `adapter:`), else the map's default. */
export function pickAdapter(m: Modules, configured: string | undefined): AdapterPick {
  const names = adapterNames(m);
  for (const [key, mod] of Object.entries(m.adapters))
    if (mod.name !== key) return { ok: false, reason: `adapter module "${key}" calls itself "${mod.name}"` };
  const name = configured ?? m.defaultAdapter ?? (names.length === 1 ? names[0] : undefined);
  const known = names.length > 0 ? names.join(", ") : "none";
  if (name === undefined)
    return {
      ok: false,
      reason: `config.yaml names no adapter and this build has no default (known: ${known})`,
    };
  const module = Object.hasOwn(m.adapters, name) ? m.adapters[name] : undefined;
  if (!module) {
    const where = configured === undefined ? "the default adapter" : "config.yaml's adapter";
    return { ok: false, reason: `${where} "${name}" isn't in this build (known: ${known})` };
  }
  return { ok: true, module };
}

/** config.yaml's `adapter:` without loading the rest (the live check); undefined when unset or unreadable. */
export function configuredAdapter(paths: Paths): string | undefined {
  try {
    return parseFile(paths.personaConfigFile, PersonaConfig, false)?.adapter;
  } catch {
    return undefined;
  }
}
