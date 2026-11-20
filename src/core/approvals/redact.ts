// What an approval shows (T10): the exact action, minus secrets. Known secret values (FUSHI's loaded
// secrets) are replaced wherever they appear, and credential-looking values the classifier can't know
// (`--password=…`, `token: …`, `Authorization: Bearer …`, a URL's `user:pass@`) are masked. Only the
// display changes (the card and the console's `approvals.list`): the recorded action and its hash stay
// exact, so a masked value still runs as recorded.
import { REDACTED } from "../audit/index.ts";

const ASSIGNED =
  /((?:^|[\s"'{,;&?])-{0,2}[\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[\w.-]*["']?\s*[:=]\s*["']?)([^\s"',;&}]{3,})/gi;
const BEARER = /\b(Bearer|Basic|token)\s+([A-Za-z0-9._~+/=-]{8,})/g;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi;

export function redactor(secretValues: () => Iterable<string>): (text: string) => string {
  return (text) => {
    let out = text;
    const known = [...secretValues()].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
    for (const v of known) out = out.split(v).join(REDACTED);
    return out
      .replace(ASSIGNED, (_m, head: string) => `${head}${REDACTED}`)
      .replace(BEARER, (_m, kind: string) => `${kind} ${REDACTED}`)
      .replace(URL_PASSWORD, (_m, head: string, _p: string, at: string) => `${head}${REDACTED}${at}`);
  };
}
