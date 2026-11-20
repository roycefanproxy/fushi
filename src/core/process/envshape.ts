// Credentials by the shape of their name (safeguards §3, owner decision 2026-11-20, option c): the one list
// of variable names a session's environment never takes from the owner's, whatever their value. A clean
// owner session inherits the owner's login-shell environment (`ownerMinusSecrets`), and a coding session an
// allowlist of it (`developer`); both are stripped of these names first. The owner passes one on purpose
// with `sessions.env.pass` (exact names), except FUSHI's own and the chat platform's bot credentials
// (`neverPassed`), which nothing passes. A tainted owner session gets fushid's basics only (the profile
// registry's tainted variant), so none of this reaches it in the first place.

/**
 * Names that look like a credential, any case: a token, secret, password (`_PASS`, `_PWD`) or passphrase,
 * an API, access, private, signing or encryption key, a credential, a cookie, a JWT, an authorization, OAuth
 * or bearer value, a webhook, a signature; `AUTH`, `PAT`, `OTP` or `KEY` as a word of the name (`_AUTH`,
 * `AUTH_`, a leading `AUTH`: never `AUTHOR` or `KEYCHAIN`), a trailing `_KEY`; as the shell capture stripped
 * before, a session (`*SESSION*`) and AWS's variables (`AWS_*`); and the credential helpers and files.
 */
export const CREDENTIAL_NAMES: readonly RegExp[] = [
  /TOKEN/i,
  /SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /PASSPHRASE/i,
  /_PASS(?:_|$)/i,
  /_PWD$/i,
  /API_?KEY/i,
  /PRIVATE_?KEY/i,
  /ACCESS_?KEY/i,
  /SIGNING_?KEY/i,
  /ENCRYPTION_?KEY/i,
  /CREDENTIAL/i,
  /COOKIE/i,
  /JWT/i,
  /AUTHORIZATION/i,
  /OAUTH/i,
  /BEARER/i,
  /WEBHOOK/i,
  /SIGNATURE/i,
  /(?:^|_)AUTH(?:_|$)/i,
  /(?:^|_)PAT(?:_|$)/i,
  /(?:^|_)OTP(?:_|$)/i,
  /(?:^|_)KEY(?:_|$)/i,
  /_KEY$/i,
  /SESSION/i,
  /^AWS_/i,
  // Where a credential lives, or a program that hands one out: a session works in its own places without
  // them, and a tool falls back to its default (the owner passes one with `sessions.env.pass`).
  /^(?:GIT|SSH)_ASKPASS$/i,
  /^PGPASSFILE$/i,
  /^NETRC$/i,
  /^KUBECONFIG$/i,
  /^GPG_AGENT_INFO$/i,
];

/**
 * Names the shapes catch that hold no credential. `SSH_AUTH_SOCK` is the path of the SSH agent's socket:
 * the agent keeps the keys, and whether a session can reach the socket is its sandbox's call (an owner
 * session's sandbox allows no Unix socket), so the name stays as it was.
 */
export const NOT_CREDENTIALS: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK"]);

/** FUSHI's own secrets in the environment: never passed, whatever any list says. */
export const FUSHI_NEVER_PASSED: readonly RegExp[] = [/^FUSHI_SECRET_/i];

/** What `neverPassedFor` reads from each chat adapter module (src/core/adapter/contract.ts `AdapterModule`). */
export interface AdapterSecretNames {
  readonly requiredSecrets: readonly string[];
  readonly secretEnvPatterns: readonly RegExp[];
}

/**
 * Never passed, whatever `sessions.env.pass` or `process.env.include` says: FUSHI's own, and the bot's of
 * every adapter module in fushid's map (each one's secret names, exactly, any case, and its patterns), so no
 * adapter's credential reaches a child whichever one is active.
 */
export function neverPassedFor(modules: Iterable<AdapterSecretNames>): RegExp[] {
  const out = [...FUSHI_NEVER_PASSED];
  for (const m of modules) {
    for (const name of m.requiredSecrets) out.push(new RegExp(`^${escapeRe(name)}$`, "i"));
    out.push(...m.secretEnvPatterns);
  }
  return out;
}

/** Whether a variable's name looks like a credential (`CREDENTIAL_NAMES`, less `NOT_CREDENTIALS`). */
export function credentialName(name: string): boolean {
  return !NOT_CREDENTIALS.has(name) && CREDENTIAL_NAMES.some((r) => r.test(name));
}

/** Whether a variable is never passed to a session (`never`: `neverPassedFor`'s list, no default). */
export function neverPassed(name: string, never: readonly RegExp[]): boolean {
  return never.some((r) => r.test(name));
}

/**
 * `env` without the variables a session never takes from the owner's environment: FUSHI's own and the bot's
 * always; credential-shaped names, and values that look like a secret (`secretValueReason`: a JWT, a bearer
 * token, a PEM block, credentials in a URL such as a `DATABASE_URL` or a proxy's, a long random string),
 * unless `pass` names them exactly; `include` (`process.env.include`, names or globs) keeps a value that
 * only looks secret, never a credential-shaped name.
 */
export function stripCredentials(
  env: Readonly<Record<string, string | undefined>>,
  never: readonly RegExp[],
  pass: readonly string[] = [],
  include: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || neverPassed(name, never)) continue;
    if (pass.includes(name)) {
      out[name] = value;
      continue;
    }
    if (credentialName(name)) continue;
    // `process.env.include` (names or globs) keeps a value that only looks secret, as the shell capture does.
    if (!anyGlob(include, name) && secretValueReason(value) !== undefined) continue;
    out[name] = value;
  }
  return out;
}

/** Why a value looks like a secret, or undefined. */
export function secretValueReason(value: string, secretValues: readonly string[] = []): string | undefined {
  if (secretValues.some((v) => v !== "" && value.includes(v))) return "holds a FUSHI secret";
  if (/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(value))
    return "value looks like a JWT";
  if (/\bBearer\s+\S/i.test(value)) return "value holds a bearer token";
  if (/-----BEGIN [A-Z0-9 ]+-----/.test(value)) return "value holds a PEM block";
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(value)) return "value has credentials in a URL";
  for (const seg of value.split(/[\s:;,=]+/)) if (looksRandom(seg)) return "value looks like a random token";
  return undefined;
}

/** ≥ 32 characters of a token alphabet, letters and digits, ≥ 4 bits per character; never a path. */
export function looksRandom(seg: string): boolean {
  if (seg.length < 32 || seg.startsWith("/") || seg.startsWith("~") || seg.startsWith(".")) return false;
  if (!/^[A-Za-z0-9+/_\-.]+$/.test(seg) || !/[A-Za-z]/.test(seg) || !/[0-9]/.test(seg)) return false;
  return entropy(seg) >= 4;
}

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** `GO*`, `*_PROXY`: a glob with `*` for any run of characters (case-sensitive). */
export function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map(escapeRe).join(".*")}$`);
  return re.test(name);
}
const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
export const anyGlob = (patterns: readonly string[], name: string): boolean =>
  patterns.some((p) => globMatch(p, name));
