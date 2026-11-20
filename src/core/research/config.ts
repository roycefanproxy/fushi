// Whether the quarantined researcher is offered (safeguards §5): only once the owner turned it on
// (`research.enabled`) and named the company's own domains (`company.domains`). `WebFetch` runs on this
// machine, inside the company network, and an intranet name no list covers would be fetched, so with no
// domains listed nobody gets `research`; fushid says why, in `fushi doctor` and once in the owner's DM.
import type { AuditLog } from "../audit/index.ts";
import type { Db } from "../registry/db.ts";

export interface ResearchConfig {
  research: { enabled: boolean };
  /** `company.domains`, the deprecated `research.companyDomains` merged in at load. */
  company: { domains: readonly string[] };
}

export type ResearchReadiness = { offered: true } | { offered: false; missing: string };

/** Offered, or the setting that's missing. */
export function researchReadiness(c: ResearchConfig): ResearchReadiness {
  if (!c.research.enabled) return { offered: false, missing: "research.enabled is false" };
  if (c.company.domains.length === 0)
    return { offered: false, missing: "company.domains is empty (the company's own domains)" };
  return { offered: true };
}

/** The owner's DM line when research isn't offered. */
export function researchOffLine(missing: string): string {
  return `Web research isn't offered to any conversation: ${missing}. Groups and conversations that read outside content have no web until config.yaml sets \`research.enabled: true\` and lists the company's own domains in \`company.domains\` (each covers its subdomains). FUSHI reads them when it starts.`;
}

/**
 * The owner's one-time DM line while config.yaml still uses the deprecated `research.companyDomains`
 * (v0.3.2's name): FUSHI reads it as part of `company.domains` until it's moved.
 */
export const COMPANY_DOMAINS_ALIAS_LINE =
  "config.yaml still lists domains under `research.companyDomains`, the old name: FUSHI reads them as part of `company.domains`, the one list of the company's own domains. Move them there (`company:` then `domains: [...]` at the top level) and remove `research.companyDomains`; FUSHI reads it when it starts.";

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
