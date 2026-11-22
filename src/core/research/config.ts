// Whether the quarantined researcher is offered (safeguards §5): only once the owner turned it on
// (`research.enabled`) and named your organisation's own domains (`company.domains`). `WebFetch` runs on
// this machine, inside your organisation's network, and an intranet name no list covers would be fetched, so
// with no domains listed nobody gets `research`; fushid says why, in `fushi doctor` and once in the owner's
// DM. The one exception is an install that says it has no internal network (`research.internalNetwork:
// false`): research is offered with no domains, and `fushi doctor` says why.
import type { AuditLog } from "../audit/index.ts";
import type { Db } from "../registry/db.ts";

export interface ResearchConfig {
  /** `internalNetwork` absent reads as true (fail closed: domains required). */
  research: { enabled: boolean; internalNetwork?: boolean };
  /** `company.domains`, the deprecated `research.companyDomains` merged in at load. */
  company: { domains: readonly string[] };
}

/** `note`: offered with no `company.domains`, and why (`fushi doctor`'s line). */
export type ResearchReadiness = { offered: true; note?: string } | { offered: false; missing: string };

/** The note when research is offered with no domains listed. */
export const NO_INTERNAL_NETWORK_NOTE =
  "offered with no company.domains: research.internalNetwork is false (this machine has no internal network)";

/** Offered (with a note when no domains were needed), or the setting that's missing. */
export function researchReadiness(c: ResearchConfig): ResearchReadiness {
  if (!c.research.enabled) return { offered: false, missing: "research.enabled is false" };
  if (c.company.domains.length === 0) {
    if (c.research.internalNetwork === false) return { offered: true, note: NO_INTERNAL_NETWORK_NOTE };
    return { offered: false, missing: "company.domains is empty (your organisation's own domains)" };
  }
  return { offered: true };
}

/** The owner's DM line when research isn't offered. */
export function researchOffLine(missing: string): string {
  return `Web research isn't offered to any conversation: ${missing}. Groups and conversations that read outside content have no web until config.yaml sets \`research.enabled: true\` and lists your organisation's own domains in \`company.domains\` (each covers its subdomains), or, for a machine with no internal network at all, sets \`research.internalNetwork: false\`. FUSHI reads them when it starts.`;
}

/**
 * The owner's one-time DM line while config.yaml still uses the deprecated `research.companyDomains`
 * (v0.3.2's name): FUSHI reads it as part of `company.domains` until it's moved.
 */
export const COMPANY_DOMAINS_ALIAS_LINE =
  "config.yaml still lists domains under `research.companyDomains`, the old name: FUSHI reads them as part of `company.domains`, the one list of your organisation's own domains. Run `fushi config migrate` at the terminal to move them there (it keeps a backup of the file; `--dry-run` shows the change first), or move them by hand (`company:` then `domains: [...]` at the top level); FUSHI reads it when it starts.";

/**
 * Tells the owner once (ever, per registry) that config.yaml still uses `research.companyDomains`; the
 * audit's `config.deprecated` row is the record. True when the line was sent now.
 */
export function tellCompanyDomainsAliasOnce(o: {
  db: Db;
  audit: AuditLog;
  persona: { research: { companyDomains?: readonly string[] | undefined } };
  tell: (text: string) => void;
}): boolean {
  if (o.persona.research.companyDomains === undefined) return false;
  const reason = "research.companyDomains";
  const told = o.db
    .prepare("SELECT 1 FROM audit WHERE kind = 'config.deprecated' AND reason = ? LIMIT 1")
    .get(reason);
  if (told) return false;
  o.audit.write({ actor: "fushid", kind: "config.deprecated", decision: "told", reason });
  o.tell(COMPANY_DOMAINS_ALIAS_LINE);
  return true;
}
