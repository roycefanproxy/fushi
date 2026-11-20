// fushid's config at start (failing closed) and `fushid --check`: validate config and secrets, then exit.
import { ConfigError, type LoadedConfig, loadConfig, type Paths } from "../core/config/load.ts";
import { inspectRegistry, type SchemaCheck } from "../core/registry/db.ts";
import { loadSecrets, SecretsError } from "../core/secrets/file.ts";
import { adapterNames, type Modules, pickAdapter } from "./adapters.ts";
import type { DaemonNotices } from "./notices.ts";

/**
 * The config, or `undefined` after printing why it can't load: its internal IDs checked against the module
 * map's adapters, `adapter:` naming one of them. A refused ACL edit is also a notice.
 */
export function loadOrReport(
  paths: Paths,
  modules: Modules,
  notices?: DaemonNotices,
): LoadedConfig | undefined {
  try {
    const config = loadConfig(paths, {
      adapters: adapterNames(modules),
      onAclInvalid: (err) => {
        console.error(`fushid: ACL edit refused, last good ACL kept: ${err.message}`);
        notices?.publish("acl.refused", { message: err.message });
      },
    });
    const pick = pickAdapter(modules, config.persona.adapter);
    if (!pick.ok) throw new ConfigError(pick.reason);
    return config;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`fushid: ${err.message}`);
      return undefined;
    }
    throw err;
  }
}

/**
 * `fushid --check --json` (upgrade walkthrough §2.7, §2.10): one JSON line, the config check and the
 * registry's schema against this code, read only (`canRun`). Run by `tools/deploy-live.sh prepare` in a new
 * slot before anything stops. Exit 0 only when both pass.
 */
export function checkJson(
  paths: Paths,
  modules: Modules,
  out: (line: string) => void = (l) => console.log(l),
): number {
  let config: { ok: boolean; error?: string };
  const errors: string[] = [];
  const original = console.error;
  // The config loader reports through console.error: kept for the JSON instead.
  console.error = (...a: unknown[]) =>
    errors.push(
      a
        .map(String)
        .join(" ")
        .replace(/^fushid: /, ""),
    );
  try {
    const loaded = loadOrReport(paths, modules);
    if (!loaded) config = { ok: false, error: errors.join("; ") || "the config didn't load" };
    else {
      try {
        loadSecrets(paths.secretsDir, paths.secretsFile);
        config = { ok: true };
      } catch (err) {
        if (!(err instanceof SecretsError)) throw err;
        config = { ok: false, error: err.message };
      }
    }
  } finally {
    console.error = original;
  }
  let schema: SchemaCheck;
  try {
    schema = inspectRegistry(paths.registryFile);
  } catch (err) {
    schema = {
      registry: -1,
      code: 0,
      floor: undefined,
      new: [],
      canRun: false,
      reason: (err as Error).message,
    };
  }
  const ok = config.ok && schema.canRun;
  out(JSON.stringify({ ok, config, schema: { ...schema, floor: schema.floor ?? null } }));
  return ok ? 0 : 1;
}

/** `fushid --check`: the exit code. */
export function check(paths: Paths, modules: Modules): number {
  const config = loadOrReport(paths, modules);
  if (!config) return 1;
  let secrets: ReturnType<typeof loadSecrets>;
  try {
    secrets = loadSecrets(paths.secretsDir, paths.secretsFile);
  } catch (err) {
    if (!(err instanceof SecretsError)) throw err;
    console.error(`fushid: ${err.message}`);
    return 1;
  }
  const pick = pickAdapter(modules, config.persona.adapter);
  const required = pick.ok ? pick.module.requiredSecrets : [];
  const missing = required.filter((n) => !secrets?.get(n));
  console.log(
    `fushid: config ok (persona ${paths.persona}, ${config.acl.chats.length} chats, ${config.repos.repos.length} repos)`,
  );
  if (missing.length > 0)
    console.log(`fushid: limited start: console only until ${missing.join(", ")} is set`);
  return 0;
}
