// The quarantined researcher's web (safeguards §5): what its `WebFetch` may reach. `WebFetch` runs in the
// CLI on this machine, outside any sandbox, so a URL it fetches is fetched from inside the owner's network.
// The researcher holds no private data, but an internal page would be private data: so it reaches only the
// public web. Refused, before the call runs:
//   - any scheme but http(s), a user or password in the URL, and a port other than the scheme's own;
//   - every IP literal, IPv4 and IPv6 (§5 names private and link-local ones; this refuses all of them, the
//     stricter reading: a public site is reached by its name);
//   - this machine (`localhost` and its subdomains), a name with no dot (an intranet's short names), and the
//     endings no public site has (`.local`, `.internal`, `.corp`, `.lan`, `.home.arpa`, …);
//   - your organisation's own domains (`company.domains`): each registrable domain, its apex and every
//     subdomain. `WebFetch` runs on this machine, inside your organisation's network, so this list is the boundary
//     for intranet names; the researcher isn't offered at all while it is empty (./config.ts);
//   - the internal hosts (`sessions.internalHosts`), and the floor's private and credentialed hosts
//     (`sessions.hostKinds`), a `*.x` pattern covering `x` too;
//   - each of those with the host as written, without a leading `www.` and with one: the CLI follows a
//     redirect that only adds or drops `www.`;
//   - a host with an empty label (`a..b`, trailing dots).
// A redirect to another host isn't followed by `WebFetch` (proven, §7): a fetch of the new URL is judged
// here on its own. A public name that resolves to a private address isn't caught (§8). Pure.
import { checkHostPattern, isIpv4, isLoopbackHost } from "../network/hosts.ts";

/** The hosts the researcher never reaches, besides the shapes refused outright. */
export interface PublicWebRules {
  /**
   * `company.domains` (the deprecated `research.companyDomains` merged in): registrable domains, each with
   * its apex and every subdomain.
   */
  companyDomains: readonly string[];
  /** `sessions.internalHosts`. */
  internalHosts: readonly string[];
  /** `sessions.hostKinds.private`. */
  privateHosts: readonly string[];
  /** `sessions.hostKinds.credentialed`. */
  credentialedHosts: readonly string[];
}

/** Last labels no public site has: names that resolve only inside a network, or never. */
const NOT_PUBLIC = new Set([
  "local",
  "localhost",
  "localdomain",
  "internal",
  "intranet",
  "corp",
  "lan",
  "home",
  "arpa",
  "private",
  "test",
  "invalid",
  "example",
  "onion",
]);

/**
 * Why the researcher may not fetch `url`, or undefined when it may: a public http(s) URL whose host no rule
 * names. Anything it can't read is refused.
 */
export function publicWebRefusal(url: unknown, rules: PublicWebRules): string | undefined {
  if (typeof url !== "string" || url.trim() === "") return "no URL";
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return "not a URL FUSHI can read";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only http and https pages";
  if (u.username !== "" || u.password !== "") return "a URL with a user or password in it";
  if (u.port !== "") return "a URL with a port: only a site's own port";
  // One trailing dot is a name written in full; any other empty label isn't a public name.
  const raw = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (host === "") return "a URL with no host";
  if (isIpv4(host) || host.includes(":") || /^[0-9.]+$/.test(host))
    return "an IP address: only public sites by their name";
  if (isLoopbackHost(host)) return "this machine";
  const labels = host.split(".");
  if (labels.some((l) => l === "")) return `${host}: a name with an empty label`;
  if (labels.length < 2) return `${host}: a name with no dot is a local network's`;
  // The host as written, without `www.` and with it: the CLI follows a redirect that adds or drops it.
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  const forms = [...new Set([host, bare, `www.${bare}`])];
  const listed = (patterns: readonly string[]) => forms.some((h) => patterns.some((p) => covers(p, h)));
  if (listed(rules.companyDomains)) return `${host}: one of your organisation's domains (company.domains)`;
  if (listed(rules.internalHosts)) return `${host}: an internal host`;
  if (listed(rules.privateHosts)) return `${host}: a private host`;
  if (listed(rules.credentialedHosts)) return `${host}: an internal API host`;
  if (NOT_PUBLIC.has(labels.at(-1) ?? "")) return `${host}: not a public name`;
  return undefined;
}

/** Whether a pattern covers a host name: the name, its apex and every subdomain; `*.x` covers `x` too. */
function covers(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase().replace(/\.$/, "");
  const c = checkHostPattern(p);
  if (!c.ok) return false;
  if (c.kind === "ip") return false;
  const base = c.kind === "wildcard" ? p.slice(2) : p;
  return host === base || host.endsWith(`.${base}`);
}
