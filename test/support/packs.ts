// Fixture packs for the T14 tests: a temporary `~/.fushi/packs/` with an in-house-style pack (placeholder
// names only), written file by file so a test can break exactly one thing.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinIdentifiers } from "../../src/core/replychecks/checks.ts";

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
