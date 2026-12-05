// A frozen copy of src/core/replychecks/links.ts as it was on main before PR #45 (e61562b), for the
// regression guard in test/links-code.test.ts: whatever this strips or defangs, the code must too. Never
// edit it to make a test pass.
// Link previews (safeguards §3): a chat client that previews a link fetches it, so a link FUSHI posts can
// carry data out in its query string or fragment to whoever serves the preview. FUSHI relies on no
// platform's switch for previews: it strips the query string and the fragment from every link in a reply to
// a group, a group post, and a DM reply from a session that read outside content, whatever the adapter. What
// stays is the scheme, host and path: the page a person can open. The finders here are the core's own and
// conservative; an adapter may add links its renderer makes (`ChatAdapter.extraLinks`), never remove one:
// its links are handled after the core's pass, on the core's output.
import type { ExtraDetector } from "../../src/core/replychecks/checks.ts";

/** A URL with a scheme, or a bare `www.` host, up to whitespace or a closing bracket or quote. */
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/gi;
/**
 * A bare `host.tld/path?query` or `host.tld?query` (chat clients link these too). The query must be
 * non-empty and the host must have a dot, so `config.yaml?` at the end of a question stays as it is.
 */
const BARE = /\b((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"'`)\]?#]*)?)([?#][^\s<>"'`)\]]+)/gi;

/**
 * `text` with every link's query string and fragment removed, and how many links were changed: the core's
 * finder first, then each link `extra` (the adapter's) names in what is left, wherever it appears, then the
 * core's finder once more, so text an adapter's cut joined into a new link (`example.c?Xom?q=…` with the
 * link `c?X`) loses its query too.
 */
export function stripLinkQueries(
  text: string,
  extra?: ExtraDetector<string>,
): { text: string; stripped: number } {
  const first = coreStrip(text);
  if (!extra) return first;
  let out = first.text;
  let stripped = first.stripped;
  for (const link of adapterLinks(out, extra)) {
    const at = link.search(/[?#]/);
    const parts = out.split(link);
    // No query or fragment to cut, or gone with a longer link cut before it.
    if (at < 0 || parts.length < 2) continue;
    stripped += parts.length - 1;
    out = parts.join(link.slice(0, at));
  }
  const again = coreStrip(out);
  return { text: again.text, stripped: stripped + again.stripped };
}

/** The core's own pass: every link it finds (`LINK`, `BARE`) without its query and fragment. */
function coreStrip(text: string): { text: string; stripped: number } {
  let stripped = 0;
  const once = text.replace(LINK, (url) => {
    const at = url.search(/[?#]/);
    if (at < 0) return url;
    stripped++;
    return url.slice(0, at);
  });
  const out = once.replace(BARE, (whole, base: string) => {
    if (/^\d+(\.\d+)+$/.test(base)) return whole;
    stripped++;
    return base;
  });
  return { text: out, stripped };
}

/**
 * The links `extra` (an adapter's) names in `text`, each once, longest first: only strings in the text, and
 * none holding whitespace (no link does; cutting one would join the text around it).
 */
function adapterLinks(text: string, extra: ExtraDetector<string> | undefined): string[] {
  if (!extra) return [];
  const found = new Set<string>();
  for (const l of extra(text))
    if (typeof l === "string" && l !== "" && !/\s/u.test(l) && text.includes(l)) found.add(l);
  return [...found].sort((a, b) => b.length - a.length);
}

/** The note a session gets when its reply's links lost their queries. */
export const STRIPPED_NOTE =
  "links' query strings and fragments were removed (chat link previews fetch them): link to the page itself";

// ---- A marked session's DM replies (safeguards §2.5) ----
// A path can carry data as well as a query can, so once a session read outside content a link in its DM
// reply is kept only if the session read that exact URL (the owner's own typed messages, a page it fetched);
// any other is defanged (`hxxps://example[.]com/…`), so no client fetches it. A markdown link whose text
// isn't its URL shows as `text (URL)`, so the owner sees every target. Runs after `stripLinkQueries`.

/** A markdown link: `[text](target)`, the target up to whitespace or the closing parenthesis. */
const MD_LINK = /\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g;

/** What ends a link in text: whitespace, a closing bracket or a quote. */
const END = "\\s<>\"'`)\\]";
/** Any `scheme://…` (`https`, `ftp`, an app's own scheme, …). */
const SCHEME_URL = String.raw`[a-z][a-z0-9+.-]*:\/\/[^${END}]+`;
/** A host label: letters of any script, digits, `_` and inner `-`. */
const LABEL = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}_-]*[\p{L}\p{N}_])?`;
/** A dotted host whose last label is letters (any script), a trailing dot allowed. */
const HOST = String.raw`(?:${LABEL}\.)+\p{L}{2,}\.?`;
const IPV4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const IPV6 = String.raw`\[[0-9a-f:.]{2,45}\]`;
const PORT = String.raw`(?::\d{1,5})`;
/** A path, or a non-empty query or fragment (`config.yaml?` at a question's end is no path). */
const PATH = String.raw`(?:\/[^${END}]*|[?#][^${END}]+)`;
/**
 * A link with a scheme, or a bare host as chat clients link them: a dotted name (`evil.com`, `evil.рф`,
 * `a_b.evil.com.`), an IPv4 or IPv6 literal, each with an optional port and path. No lookbehind: whatever
 * precedes it (`x:`, `@`, `..`), a client may still link the host.
 */
const ANY_LINK = new RegExp(
  `(${SCHEME_URL})|((${HOST})(${PORT}?)(${PATH}?)|(${IPV4}|${IPV6})(${PORT}?)(${PATH}?))`,
  "giu",
);
/**
 * Endings of file names, which look like bare hosts (`README.md`, `config.yaml`, `Node.js`): such a name with
 * no port or path is left alone. Any other bare host is held, with or without a path.
 */
const FILE_ENDINGS = new Set(
  (
    "md txt json yaml yml toml ini cfg conf log csv tsv xml html htm css scss js mjs cjs jsx ts tsx go py rb " +
    "rs java kt swift c h cc cpp hpp cs php pl sh bash zsh fish sql lock env pem pub key crt png jpg jpeg gif " +
    "svg webp pdf zip gz tgz tar bz2 xz dmg pkg exe dll so dylib wasm proto graphql vue svelte dart lua r " +
    "ipynb mdx rst tex bak tmp diff patch plist"
  ).split(" "),
);

/** A URL as a marked session's links compare it: no query, no fragment, a trailing `/` off a bare host. */
export function linkKey(url: string): string | undefined {
  try {
    const u = new URL(/^www\./i.test(url) ? `https://${url}` : url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.search = "";
    u.hash = "";
    return u.href.replace(/^(https?:\/\/[^/]+)\/$/, "$1");
  } catch {
    return undefined;
  }
}

/**
 * A link no client fetches: `http(s)` as `hxxp(s)`, any other scheme's `://` as `[:]//`, every dot of the
 * host as `[.]` and an IPv6 literal's colons as `[:]`.
 */
export function defang(url: string): string {
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\[[^\]]*\]|[^/?#\s]+)(.*)$/iu.exec(url);
  if (!m) return url;
  const s = m[1]?.toLowerCase();
  const scheme =
    s === undefined ? "" : s === "http" || s === "https" ? `${s.replace("http", "hxxp")}://` : `${s}[:]//`;
  const host = (m[2] ?? "")
    .replaceAll(".", "[.]")
    .replace(/^\[(.*)\]/, (_w, ip: string) => `[${ip.replaceAll(":", "[:]")}]`);
  return `${scheme}${host}${m[3] ?? ""}`;
}

/**
 * `defang`, for a link only an adapter's renderer makes: where `defang` changes nothing (a dotless host,
 * `intranet/page`), every `/` and `:` as `[/]` and `[:]`; with neither, the whole of it in brackets.
 */
function defangAny(link: string): string {
  const d = defang(link);
  if (d !== link) return d;
  const sep = link.replace(/[/:]/g, (c) => `[${c}]`);
  return sep !== link ? sep : `[${link}]`;
}

/**
 * A marked session's DM text with its links held to what it read: a markdown link as `text (URL)`, then
 * every link not in `read` (as `linkKey` gives them) defanged: any scheme, and bare hosts (a dotted name
 * that isn't a file name's ending, or with a port or path; an IP literal with a port or path). Then each
 * link `extra` (the adapter's) names in what is left, unless it is one the session read. How many links
 * were changed.
 */
export function heldLinks(
  text: string,
  read: ReadonlySet<string>,
  extra?: ExtraDetector<string>,
): { text: string; changed: number } {
  let changed = 0;
  const shown = text.replace(MD_LINK, (_whole, label: string, target: string) => {
    if (label.trim() === target) return target;
    changed++;
    return `${label} (${target})`;
  });
  const keep = (url: string) => {
    const k = linkKey(url);
    return k !== undefined && read.has(k);
  };
  const out = shown.replace(
    ANY_LINK,
    (
      whole: string,
      schemed: string | undefined,
      _bare: string | undefined,
      host: string | undefined,
      port: string | undefined,
      path: string | undefined,
      ip: string | undefined,
      ipPort: string | undefined,
      ipPath: string | undefined,
    ) => {
      if (schemed !== undefined) {
        if (keep(schemed)) return whole;
      } else if (host !== undefined) {
        const tld = host.replace(/\.$/, "").split(".").at(-1)?.toLowerCase() ?? "";
        if (!port && !path && FILE_ENDINGS.has(tld)) return whole;
        if (keep(`https://${whole}`) || keep(`http://${whole}`)) return whole;
      } else if (ip !== undefined) {
        if (!ipPort && !ipPath) return whole;
        if (keep(`https://${whole}`) || keep(`http://${whole}`)) return whole;
      }
      changed++;
      return defang(whole);
    },
  );
  let held = out;
  for (const link of adapterLinks(held, extra)) {
    if (keep(link) || keep(`https://${link}`) || keep(`http://${link}`)) continue;
    const parts = held.split(link);
    if (parts.length < 2) continue;
    const safe = defangAny(link);
    changed += parts.length - 1;
    held = parts.join(safe);
  }
  return { text: held, changed };
}

/** The note a session gets when its reply's links were held (safeguards §2.5). */
export const HELD_NOTE =
  "this conversation read outside content, so links it didn't read were defanged (hxxps://example[.]com) and markdown links show their targets";
