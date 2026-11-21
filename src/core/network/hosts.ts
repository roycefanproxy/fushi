// Host patterns (T7 sessions, T8 manifests): one syntax and one matching rule for the persona's
// `sessions.internalHosts` and `sessions.publicDocHosts`, a tool manifest's `hosts`, the risk classifier and
// the manifest runner's proxy. Pure: imports zod only, so the config and manifest schemas can use it.
//
//   example.com     the host and its subdomains (passed to the sandbox as `example.com` and `*.example.com`)
//   *.example.com   subdomains only, not example.com itself (the sandbox's own wildcard, passed as is)
//   10.1.2.3        exactly that IPv4 address; an IP is reached only when written out like this
//
// Refused: a bare `*`, a `*` anywhere but one leading `*.` label, a wildcard over a single label
// (`*.com`), a wildcard or name over an IP, IPv6, ports, CIDR ranges, upper case.
import { z } from "zod";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);
const IPV4_PART = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const IPV4 = new RegExp(`^${IPV4_PART}(?:\\.${IPV4_PART}){3}$`);

export type HostPatternKind = "name" | "wildcard" | "ip";

export type HostPatternCheck = { ok: true; kind: HostPatternKind } | { ok: false; reason: string };

export const isIpv4 = (host: string): boolean => IPV4.test(host);

/** Checks one pattern strictly; the reason is written for whoever edits the file. */
export function checkHostPattern(raw: string): HostPatternCheck {
  if (raw === "*" || raw === "*.") return { ok: false, reason: "a bare * would allow every host" };
  if (raw !== raw.toLowerCase()) return { ok: false, reason: "host patterns are lower case" };
  if (raw.includes(":") || raw.includes("[")) return { ok: false, reason: "no IPv6 addresses or ports" };
  if (raw.includes("/")) return { ok: false, reason: "no URLs, paths or CIDR ranges: a host name" };
  if (isIpv4(raw)) return { ok: true, kind: "ip" };
  const wildcard = raw.startsWith("*.");
  const rest = wildcard ? raw.slice(2) : raw;
  if (rest.includes("*")) return { ok: false, reason: "only one leading *. label may be a wildcard" };
  if (!HOST_NAME.test(rest)) return { ok: false, reason: "not a host name" };
  const labels = rest.split(".");
  // A name whose last label is all digits reads as (part of) an IP address: refused, IPs are exact only.
  if (/^[0-9]+$/.test(labels.at(-1) ?? ""))
    return { ok: false, reason: "an IP address is allowed only written out exactly (like 10.1.2.3)" };
  if (wildcard && labels.length < 2)
    return { ok: false, reason: "a wildcard needs at least two labels after *. (like *.example.com)" };
  return { ok: true, kind: wildcard ? "wildcard" : "name" };
}

/** A host pattern in a config or manifest file. */
export const HostPattern = z
  .string()
  .min(1)
  .max(255)
  .superRefine((value, ctx) => {
    const c = checkHostPattern(value);
    if (!c.ok) ctx.addIssue({ code: "custom", message: `host pattern "${value}": ${c.reason}` });
  });

/** A list of host patterns, each at most once; absent stays absent. */
export const hostPatternArray = (max: number) =>
  z
    .array(HostPattern)
    .max(max)
    .refine((l) => new Set(l).size === l.length, "host patterns must be unique");

/** A list of host patterns, each at most once; empty when absent. */
export const hostPatternList = (max: number) => hostPatternArray(max).default([]);

/** A host as a connection names it: lower case, without brackets or a trailing dot. */
export function normaliseHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

/** Whether `host` (a name or an IP literal) matches one pattern. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = normaliseHost(host);
  const c = checkHostPattern(pattern);
  if (!c.ok || h === "") return false;
  if (c.kind === "ip") return h === pattern;
  if (isIpv4(h) || h.includes(":")) return false;
  if (c.kind === "wildcard") return h.endsWith(pattern.slice(1));
  return h === pattern || h.endsWith(`.${pattern}`);
}

export const matchesAny = (host: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => hostMatches(host, p));

/** The patterns as the Agent SDK sandbox's `network.allowedDomains` takes them. */
export function sandboxDomains(patterns: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of patterns) {
    const c = checkHostPattern(p);
    if (!c.ok) continue;
    out.add(p);
    if (c.kind === "name") out.add(`*.${p}`);
  }
  return [...out];
}

/** A plain host name or IPv4 literal a connection could name (for hosts read from tool output). */
export function isConnectableHost(host: string): boolean {
  const h = normaliseHost(host);
  return isIpv4(h) || (HOST_NAME.test(h) && !/^[0-9]+$/.test(h.split(".").at(-1) ?? ""));
}

/** The eight 16-bit groups of an IPv6 literal (an embedded IPv4 tail allowed), or undefined. */
function ipv6Groups(host: string): number[] | undefined {
  let h = host;
  const tail: number[] = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (m) {
    if (!isIpv4(m[2] as string)) return undefined;
    const [a, b, c, d] = (m[2] as string).split(".").map(Number) as [number, number, number, number];
    tail.push((a << 8) | b, (c << 8) | d);
    h = m[1] as string;
    if (!h.endsWith("::")) h = h.slice(0, -1);
  }
  const halves = h.split("::");
  if (halves.length > 2) return undefined;
  const part = (s: string) => (s === "" ? [] : s.split(":"));
  const head = part(halves[0] as string);
  const rest = halves.length === 2 ? part(halves[1] as string) : [];
  const want = 8 - tail.length;
  // Without `::` every group is written; with it, it stands for at least one.
  if (halves.length === 1 ? head.length !== want : head.length + rest.length >= want) return undefined;
  const fill = Array<string>(want - head.length - rest.length).fill("0");
  const groups = [...head, ...fill, ...rest].map((g) =>
    /^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : -1,
  );
  if (groups.some((g) => g < 0)) return undefined;
  return [...groups, ...tail];
}

/**
 * Whether `host` (as a URL or connection names it) is this machine: `localhost` and its subdomains,
 * 127.0.0.0/8, 0.0.0.0/8 (a connection to 0.0.0.0 reaches localhost), `::1`, `::`, and those IPv4 addresses
 * mapped into IPv6. A name that only resolves to a local address isn't caught here: hosts are decided by
 * name.
 */
export function isLoopbackHost(host: string): boolean {
  const h = normaliseHost(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = (a: number) => a === 127 || a === 0;
  if (isIpv4(h)) return v4(Number(h.split(".")[0]));
  if (!h.includes(":")) return false;
  const g = ipv6Groups(h);
  if (g === undefined) return false;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(7) && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d).
  if (zeros(5) && (g[5] === 0xffff || g[5] === 0)) return v4((g[6] as number) >> 8);
  return false;
}

/**
 * The persona's host kinds (`sessions.hostKinds`, safeguards §3 network floor): which host patterns
 * outsiders can't read (`private`: a session's sandbox may reach them), which are multi-tenant (package
 * registries, code hosts, SaaS APIs where any tenant can receive data), and which take the owner's own login
 * (`credentialed`: an internal API that accepts a token a CLI keeps in the home, which any process in an owner
 * session could read). Multi-tenant and credentialed hosts are reached only through pack tools and fushid's
 * own tools, each behind its own per-call proxy; never from a session's sandbox.
 */
export interface HostKinds {
  private: readonly string[];
  multiTenant: readonly string[];
  /** Absent means none (a kinds object built before the key existed). */
  credentialed?: readonly string[];
}

/** Whether `pattern` covers every host `entry` does (same pattern, or a wider one). */
function covers(pattern: string, entry: string): boolean {
  if (pattern === entry) return true;
  const base = entry.startsWith("*.") ? entry.slice(2) : entry;
  if (isIpv4(base) || isIpv4(pattern)) return false;
  // `example.com` covers itself and every subdomain; `*.example.com` only the subdomains. An entry's every
  // host is covered when its base is: `*.a.example.com` by `example.com` or `*.example.com`.
  return hostMatches(base, pattern);
}

/** Whether one of `patterns` covers `entry` (a host or a host pattern): the same pattern, or a wider one. */
export const coveredBy = (entry: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => covers(p, entry));

/**
 * The network floor of a session's hosts (safeguards §3): `allowed`, the entries its sandbox may reach (a
 * private kind covers each, and no multi-tenant or credentialed kind does); `denied`, every multi-tenant
 * and credentialed pattern (the sandbox denies them even where a wider private pattern would allow them);
 * `unclassified`, the entries no kind covers, which count as multi-tenant (fail closed). `alsoPrivate`:
 * entries the owner allowed on a card for this session alone, private by that tap (never a multi-tenant or
 * credentialed one, whatever the tap).
 */
export function hostFloor(
  hosts: readonly string[],
  kinds: HostKinds,
  alsoPrivate: readonly string[] = [],
): { allowed: string[]; denied: string[]; unclassified: string[] } {
  const allowed: string[] = [];
  const unclassified: string[] = [];
  const credentialed = kinds.credentialed ?? [];
  for (const h of new Set(hosts)) {
    if (coveredBy(h, credentialed) || coveredBy(h, kinds.multiTenant)) continue;
    if (alsoPrivate.includes(h) || coveredBy(h, kinds.private)) allowed.push(h);
    else unclassified.push(h);
  }
  return { allowed, denied: [...new Set([...kinds.multiTenant, ...credentialed])], unclassified };
}

/** The company's own domains (`company.domains`) and its hosts (`sessions.internalHosts`), for the note. */
export interface CompanyNames {
  domains: readonly string[];
  internalHosts?: readonly string[];
  /** The internal hosts' key as config.yaml has it, for the words; default `sessions.internalHosts`. */
  internalHostsKey?: string;
}

/** Whether an entry (a host or `*.` pattern) is under one of your organisation's domains (apex included). */
export function underCompanyDomain(entry: string, domains: readonly string[]): boolean {
  const base = entry.startsWith("*.") ? entry.slice(2) : entry;
  if (isIpv4(base)) return false;
  return domains.some((d) => base === d || base.endsWith(`.${d}`));
}

/**
 * The owner's note at start (safeguards §3): the listed hosts (internal, doc and repo hosts) no kind covers,
 * which every sandbox leaves out as multi-tenant until the owner classifies them; undefined when there is
 * nothing to say. A host under `company.domains` gets its own line (it is still multi-tenant until it is
 * classified: nothing is private by its name), and a `sessions.internalHosts` name outside every
 * `company.domains` entry is named, a possible typo (informational: nothing changes).
 */
export function floorNote(
  listed: readonly string[],
  kinds: HostKinds,
  company: CompanyNames = { domains: [] },
): string | undefined {
  const { unclassified } = hostFloor(listed, kinds);
  const ours = unclassified.filter((h) => underCompanyDomain(h, company.domains));
  const others = unclassified.filter((h) => !ours.includes(h));
  const lines: string[] = [];
  if (ours.length > 0) {
    const one = ours.length === 1;
    const names = ours.map((h) => `\`${h}\``).join(", ");
    lines.push(
      `${one ? `Internal host ${names} isn't` : `Internal hosts ${names} aren't`} classified yet: list ${one ? "it" : "each"} under sessions.hostKinds.private if outsiders can't read what ${one ? "it receives" : "they receive"}, or sessions.hostKinds.credentialed if ${one ? "it takes" : "they take"} your login, then restart FUSHI. Until then no session's sandbox reaches ${one ? "it" : "them"} (counted as multi-tenant).`,
    );
  }
  if (others.length > 0) {
    const one = others.length === 1;
    lines.push(
      `${one ? "This host isn't" : "These hosts aren't"} classified, so no session's sandbox reaches ${one ? "it" : "them"} (counted as multi-tenant): ${others.join(", ")}. In config.yaml, list each under sessions.hostKinds.private (outsiders can't read what it receives), sessions.hostKinds.multiTenant (a package registry, code host or SaaS API) or sessions.hostKinds.credentialed (an API that takes your own login), then restart FUSHI.`,
    );
  }
  if (company.domains.length > 0) {
    const outside = (company.internalHosts ?? []).filter(
      (h) => !isIpv4(h) && !underCompanyDomain(h, company.domains),
    );
    if (outside.length > 0)
      lines.push(
        `Not under company.domains (a typo?), in ${company.internalHostsKey ?? "sessions.internalHosts"}: ${outside.join(", ")}. Nothing changes: just a check.`,
      );
  }
  return lines.length > 0 ? lines.join("\n\n") : undefined;
}
