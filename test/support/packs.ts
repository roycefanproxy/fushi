// Fixture packs for the T14 tests: a temporary `~/.fushi/packs/` with an in-house-style pack (placeholder
// names only), written file by file so a test can break exactly one thing. And the `pack_request` world:
// PackRequests over temp folders, with the real loader.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PersonaConfig } from "../../src/core/config/schema.ts";
import { type ConfigChangeRecord, ConfigTrial, changeRecordFile } from "../../src/core/config/trial.ts";
import {
  asPackRequest,
  type PackRequestInput,
  PackRequests,
  type PackRequestsOptions,
  packRecordKey,
} from "../../src/core/packs/install.ts";
import { loadPacks, type PackLoad } from "../../src/core/packs/load.ts";
import type { RefusalDetail } from "../../src/core/packs/refusal-notice.ts";
import { builtinIdentifiers } from "../../src/core/replychecks/checks.ts";
import { FUSHI_TOOLS } from "../../src/core/sessions/profiles.ts";

export const BUNDLED = fileURLToPath(new URL("../../packs", import.meta.url));

export const doc = (h: Record<string, string | string[] | undefined>, body: string): string => {
  const lines = ["---"];
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    lines.push(Array.isArray(v) ? `${k}: [${v.join(", ")}]` : `${k}: ${v}`);
  }
  lines.push("---", body);
  return `${lines.join("\n")}\n`;
};

/** The acme pack's files by relative path. */
export function acmeFiles(): Record<string, string> {
  return {
    "pack.yaml":
      "schemaVersion: 1\nname: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n",
    "skills/metrics/SKILL.md":
      "---\nname: metrics\ndescription: Query service metrics.\n---\nUse metrics-cli.\n",
    "skills/metrics/tools.yaml": [
      "tools:",
      "  - name: acme_stats",
      "    description: Error rate for one service.",
      "    args:",
      "      service:",
      "        type: pattern",
      "        regex: '[a-z0-9-]+'",
      "        maxLen: 60",
      "    command: [metrics-cli, query, '--service={service}']",
      "    timeoutMs: 15000",
      "    cap: { bytes: 65536, lines: 300 }",
      "    dataClass: aggregate",
      "    profiles: [owner, group]",
      "",
    ].join("\n"),
    "policy.yaml": [
      "id_patterns:",
      "  - name: ticket",
      "    regex: 'TCK-[0-9]{4,8}'",
      "person_patterns:",
      "  - name: staff handle",
      "    regex: 'staff:[a-z]{2,20}'",
      "alert_sources:",
      "  - name: error-rate",
      "    title: '^\\[(?<status>[A-Z]+)(?::[0-9]+)?\\] (?<rule>[A-Za-z0-9]+) \\((?<service>[a-z0-9-]+) (?<region>[a-z0-9-]+) (?<priority>P[0-9]) (?<severity>[a-z]+)\\)$'",
      "    fields: { Cluster: cluster, Rule: ruleName }",
      "    tags: { svc: svcTag, to_svc: toService }",
      "    ids: { panel: { param: panel, host: metrics.example } }",
      "    resolved_when: '^\\[RESOLVED(?::[0-9]+)?\\]'",
      "    incident: { same: [rule, region], window: 6h }",
      "    person_fields: [Oncall]",
      "  - name: panic",
      "    title: '^(?<service>[a-z0-9-]+)\\(prod\\) panicked$'",
      "    fields: { Commit: commit, Instance: instance }",
      "    ids: { errorId: { param: error_id } }",
      "    incident: { same: [service, errorId] }",
      "    person_fields: [Assignee]",
      "incident_rooms:",
      "  - shared_by: alert_source",
      "    name: '^(?<rule>.+)$'",
      "",
    ].join("\n"),
    "knowledge/index.md": [
      "# Payments knowledge",
      "## Runbooks",
      "- [Refund job retries](runbooks/refund-retries.md): the refund job is stuck or retrying",
      "- [Checkout 5xx](runbooks/checkout-5xx.md): checkout errors spike",
      "## Incidents",
      "- [Refund outage, October](incidents/2026-10-refunds.md): the root cause",
      "## Security",
      "- [Gateway auth bypass](security/gateway-auth-bypass.md): mitigation",
      "- [Token rotation](security/token-rotation.md): the rotation plan",
      "## Glossary",
      "- [支付术语](glossary/terms.md): 术语表",
      "",
    ].join("\n"),
    "knowledge/runbooks/refund-retries.md": doc(
      {
        title: "Refund job retries",
        owner: "payments oncall",
        updated: "2026-09-14",
        class: "group-safe",
        summary: "When the refund job retries and how to tell it's stuck.",
      },
      "# Retries\n\nThe job retries 3 times, after 1, 5 and 30 minutes.\nThen it parks the refund for a person.",
    ),
    "knowledge/runbooks/checkout-5xx.md": doc(
      {
        title: "Checkout 5xx",
        owner: "checkout team",
        updated: "2026-10-30",
        class: "group-safe",
        link: "https://docs.example/runbooks/checkout-5xx",
      },
      "# Steps\n\n1. Check whether it's one region.\n2. If so, fail over.",
    ),
    "knowledge/incidents/2026-10-refunds.md": doc(
      {
        title: "Refund outage postmortem",
        owner: "payments oncall",
        updated: "2026-10-20",
        class: "owner-only",
      },
      "# Root cause\n\nA retry storm against the ledger.",
    ),
    "knowledge/security/gateway-auth-bypass.md": doc(
      {
        title: "Gateway auth bypass",
        owner: "security oncall",
        updated: "2026-11-10",
        class: "restricted",
        audience: ["sec-gateway-incident"],
      },
      "# Mitigation\n\nBlock the legacy token path at the edge.",
    ),
    "knowledge/security/token-rotation.md": doc(
      {
        title: "Token rotation",
        owner: "security oncall",
        updated: "2026-11-11",
        class: "restricted",
        audience: ["sec-gateway-incdent"],
      },
      "# Plan\n\nRotate the gateway tokens tomorrow.",
    ),
    "knowledge/glossary/terms.md": doc(
      { title: "支付术语表", owner: "payments team", updated: "2026-08-01", class: "group-safe" },
      "# 术语\n\n退款重试：退款任务失败后的自动重试。",
    ),
    "knowledge/runbooks/old-pager.md": doc(
      { title: "Old pager", owner: "payments oncall", class: "group-safe" },
      "Obsolete.",
    ),
  };
}

export function writePack(root: string, name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

export function tempPacks(): string {
  return mkdtempSync(join(tmpdir(), "fushi-packs-"));
}

export const IDENTIFIERS = builtinIdentifiers(["lark", "fake"]);

/** The install-record key a test fushid signs with (`packRecordKey`, as compose derives it from the registry's). */
export const KEY = packRecordKey(Buffer.alloc(32, 7));
/** FUSHI's own tool names, which no pack tool may take. */
export const RESERVED = new Set(Object.values(FUSHI_TOOLS).flat());
/** The approval and session a tap runs under. */
export const WHO = { approvalId: "a1", sessionId: "s1" };
/** acme's stats tool's manifest, relative to the pack. */
export const STATS = "skills/metrics/tools.yaml";
/** The owner's own fix: the stats tool reaches the Keychain. */
export const KEYCHAIN = [{ op: "set", tool: "acme_stats", path: ["keychain"], value: true }];

/** A `change` of `pack` with these operations, read as a session's input is (it must read). */
export function change(ops: unknown[], pack = "acme"): PackRequestInput {
  const r = asPackRequest({ action: "change", pack, ops });
  assert.ok(!("refused" in r), JSON.stringify(r));
  return r;
}

/** A pack-request world's folders, config and live load: what `options` builds PackRequests' options from. */
export interface PackHome {
  home: string;
  /** `<home>/src`, the source folder's parent. */
  srcRoot: string;
  /** `<home>/src/acme`. */
  sourceDir: string;
  /** `<home>/packs`, FUSHI's installed packs. */
  packsDir: string;
  personaDir: string;
  /** `<home>/backups/packs`. */
  backupsDir: string;
  readonly config: PersonaConfig;
  /** The live load, with pack `name` read from `dir` when staged. */
  load: (stageAt?: { name: string; dir: string }) => PackLoad;
  /** The change records of the restarts PackRequests asked for. */
  restarts: ConfigChangeRecord[];
  /** The refusal details PackRequests told the owner. */
  told: RefusalDetail[];
}

/**
 * PackRequests over a temp FUSHI home: `packs/`, a persona and the pack backups, and pack acme's source in
 * `src/acme`, installed as it is unless `installed` says otherwise. config.yaml loads git, knowledge and acme,
 * acme sourced from that folder, plus what `config` adds; the load is the real loader's. Its restarts and the
 * details it tells the owner are kept; its clock reads 2026-12-11 10:00 UTC; `options` sets any other option.
 */
export function packRequestsWorld(
  o: {
    /** The temp folder's name prefix. */
    prefix?: string;
    /** The source's files (default: acme's). */
    source?: Record<string, string> | undefined;
    /** The installed folder's files (default: the source's); null: not installed. */
    installed?: Record<string, string> | null | undefined;
    /** config.yaml's fields over the defaults (`packs`, and acme's `packSources` entry). */
    config?: (sourceDir: string) => Record<string, unknown>;
    /** The staged pack loads even when config.yaml's `packs` doesn't name it, as compose's load does. */
    loadStaged?: boolean;
    /** PackRequests' options over the defaults. */
    options?: Partial<PackRequestsOptions> | ((w: PackHome) => Partial<PackRequestsOptions>);
  } = {},
): PackHome & { requests: PackRequests; setConfig: (input: Record<string, unknown>) => void } {
  const home = mkdtempSync(join(tmpdir(), o.prefix ?? "fushi-packs-"));
  const packsDir = join(home, "packs");
  const personaDir = join(home, "personas", "fushi");
  const backupsDir = join(home, "backups", "packs");
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(personaDir, { recursive: true });
  const srcRoot = join(home, "src");
  mkdirSync(srcRoot, { recursive: true });
  const source = o.source ?? acmeFiles();
  const sourceDir = writePack(srcRoot, "acme", source);
  if (o.installed !== null) writePack(packsDir, "acme", o.installed ?? source);
  let config = PersonaConfig.parse({
    packs: ["git", "knowledge", "acme"],
    packSources: { acme: { dir: sourceDir } },
    ...o.config?.(sourceDir),
  });
  const load = (stageAt?: { name: string; dir: string }) =>
    loadPacks({
      names:
        o.loadStaged && stageAt && !config.packs.includes(stageAt.name)
          ? [...config.packs, stageAt.name]
          : config.packs,
      bundledDir: BUNDLED,
      homeDir: packsDir,
      ...(stageAt ? { stageAt } : {}),
      reservedTools: RESERVED,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
  const restarts: ConfigChangeRecord[] = [];
  const told: RefusalDetail[] = [];
  const base: PackHome = {
    home,
    srcRoot,
    sourceDir,
    packsDir,
    personaDir,
    backupsDir,
    get config() {
      return config;
    },
    load,
    restarts,
    told,
  };
  const requests = new PackRequests({
    homeDir: packsDir,
    backupsDir,
    personaDir,
    config: () => config,
    snapshot: () => undefined,
    load: (name, dir) => load({ name, dir }),
    live: () => load(),
    sourceLimits: () => ({ home: join(home, "home"), inside: [packsDir, join(home, "backups")] }),
    recordKey: () => KEY,
    restart: (r) => restarts.push(r),
    tellOwner: (r) => {
      told.push(r);
      return true;
    },
    now: () => new Date("2026-12-11T10:00:00Z"),
    ...(typeof o.options === "function" ? o.options(base) : o.options),
  });
  return Object.assign(base, {
    requests,
    /** config.yaml as the owner changed it. */
    setConfig: (input: Record<string, unknown>) => {
      config = PersonaConfig.parse(input);
    },
  });
}

/**
 * A trial of the change recorded in `personaDir` that never comes back healthy: it starts, then 3 minutes of
 * one-second ticks run out and it rolls the change back. The records it gave up, oldest first; it fails the
 * test if the change held.
 */
export function failedTrial(personaDir: string): ConfigChangeRecord[] {
  let t = Date.now();
  const gaveUp: ConfigChangeRecord[] = [];
  const trial = new ConfigTrial({
    recordFile: changeRecordFile(personaDir),
    now: () => new Date(t),
    setInterval: () => 1,
    clearInterval: () => {},
    confirmed: () => assert.fail("the change held"),
    gaveUp: (r) => gaveUp.push(r),
    ended: () => {},
  });
  assert.ok(trial.start(), "a change on trial");
  for (let i = 0; i < 180; i++) {
    t += 1000;
    trial.tick();
  }
  return gaveUp;
}
