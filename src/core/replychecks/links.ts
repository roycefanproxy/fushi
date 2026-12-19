// Link previews (safeguards §3): a chat client that previews a link fetches it, so a link FUSHI posts can
// carry data out in its query string or fragment to whoever serves the preview. FUSHI relies on no
// platform's switch for previews: it strips the query string and the fragment from every link in a reply to
// a group, a group post, and a DM reply from a session that read outside content, whatever the adapter. What
// stays is the scheme, host and path: the page a person can open. The finders here are the core's own and
// conservative; an adapter may add links its renderer makes (`ChatAdapter.extraLinks`), never remove one:
// its links are handled after the core's pass, on the core's output.
import { domainToUnicode } from "node:url";
import type { ExtraDetector } from "./checks.ts";
import { codeRanges, type Range } from "./coderanges.ts";
import { IDN_TLDS, ROOT_TLDS } from "./tlds.ts";

/**
 * Where a URL with a scheme, or a bare `www.` host, starts in a word of the finders' copy (`shadowOf`); it
 * runs to the word's end. Only where no ASCII letter stands before it in the text itself (`linkIn`): the copy
 * joins `x<U+200B>https://` into one word, but the text has a link there.
 */
const LINK_HEAD = /(?:https?:\/\/|www\.)(?=[^\s<>"'`)\]])/gi;
/** A character of a bare host's label, as the query stripping reads one (`BARE`). */
const BARE_LABEL = String.raw`[\p{L}\p{M}\p{N}_-]`;
/**
 * The last labels a bare host may end in, for the query stripping (`BARE`): ASCII letters, fullwidth or not
 * (`com`, `ｃｏｍ`), or an IDN's ASCII form (`xn--p1ai`), whatever they spell, as losing a query costs
 * nothing; and in another script only a top-level domain (`IDN_TLDS`, as written: `рф`, `中国`), since prose
 * in a script written without spaces may hold `.` and `?` (`已合并.要发布吗?我觉得可以`).
 */
const BARE_ENDING = [
  "xn--[a-z0-9-]{1,59}",
  "[a-z\\uFF21-\\uFF3A\\uFF41-\\uFF5A]{2,}",
  ...new Set(
    [...IDN_TLDS].flatMap((t) => {
      const u = domainToUnicode(t);
      return u === "" || u === t ? [] : [u.normalize("NFC"), u.normalize("NFD")];
    }),
  ),
].join("|");
/**
 * Where a bare link's query string or fragment starts: a `?` or `#` with something after it, right after a
 * `host.tld`, a `host.tld/path`, either with a port (`evil.com:8080/p`), or an IPv4 address with a port, a
 * path or neither (chat clients link these too). The query must be non-empty, so `config.yaml?` at the end of
 * a question stays as it is, and a host must have a dot. A label is a run of letters of any script with their
 * marks, digits, `_` and `-` (`café.com`, `ｅｖｉｌ.com`, `x_evil.example`, `evil_.com`), and a host starts
 * where none of those stands before it, or after 63 of them (a run past DNS's limit, which no label can be,
 * hides none): a `_` hides no host (owner decision 2026-12-20). Its last label is one of `BARE_ENDING`'s. An
 * IPv4 address starts after anything but a letter, a digit or a dot (`升级到1.2.3.4?还是` is prose).
 * It is read backwards from each `?` and `#` (a lookbehind), so what it reads stops at the `?` or `#` before,
 * and labels and their count are held to DNS's limits: a long word costs time in proportion to its length.
 */
const BARE = new RegExp(
  String.raw`(?=[?#][^\s<>"'\x60)\]])(?<=(?:(?:(?<!${BARE_LABEL})|(?<=${BARE_LABEL}{63}))(?:${BARE_LABEL}{1,63}\.){1,126}(?:${BARE_ENDING})\.?|(?<![\p{L}\p{N}.])\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:\/[^\s<>"'\x60)\]?#]*)?)`,
  "giu",
);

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

/**
 * The core's own pass, every link it finds (`LINK_HEAD`, `BARE`) without its query and fragment, as two
 * readings of the same text find them: as written (`asWritten`) and the finders' copy (`shadowOf`). What
 * either cuts goes: the copy joins words across the characters it drops, which can hide a link the text shows
 * (`_<U+200B>evil.com/p?q=…`) as well as show one it hides. How many links lost a query, in the reading that
 * cut most.
 */
function coreStrip(text: string): { text: string; stripped: number } {
  const cuts: Range[] = [];
  let stripped = 0;
  for (const sh of [asWritten(text), shadowOf(text)])
    stripped = Math.max(stripped, stripCuts(text, sh, cuts));
  let out = "";
  let last = 0;
  for (const r of merged(cuts.sort((a, b) => a.start - b.start || b.end - a.end))) {
    out += text.slice(last, r.start);
    last = r.end;
  }
  return { text: out + text.slice(last), stripped };
}

/**
 * One reading of `coreStrip` (`sh`: the text as written, or the finders' copy): each query and fragment it
 * finds, as a span of `text` to cut, added to `cuts`. How many.
 */
function stripCuts(text: string, sh: Shadow, cuts: Range[]): number {
  let stripped = 0;
  // A link (`LINK_HEAD`, `BARE`) runs to its word's end, so each cut keeps a word's start: the shortest wins.
  for (const w of sh.text.matchAll(WORD)) {
    const word = w[0];
    let keep = word.length;
    const link = linkIn(word, w.index, text, sh);
    const q = link >= 0 ? word.slice(link).search(/[?#]/) : -1;
    if (q >= 0) {
      keep = link + q;
      stripped++;
    }
    const bare = stripBare(word.slice(0, keep));
    if (bare.length < keep) {
      keep = bare.length;
      stripped++;
    }
    // From its `?` or `#` to the word's end in `text`: invisible characters at the end of a query go with it,
    // those before it stay (a name holding one is no file name: `a.example.md<U+3164>?x` stays a host).
    if (keep < word.length) cuts.push({ start: sh.at(w.index + keep), end: sh.at(w.index + word.length) });
  }
  return stripped;
}

/**
 * Where the first link (`LINK_HEAD`) starts in `word`, the word of the finders' copy at `at`, or -1: a start
 * with no ASCII letter before it in `text`, as a marked reply's scheme starts (`SCHEME_HEAD`). A `_` or a
 * digit ends a word here, though not for `\b`: a chat client links `x_https://…` and `a_www.…` from the
 * scheme or `www.`, query and all (owner decision 2026-12-20).
 */
function linkIn(word: string, at: number, text: string, sh: Shadow): number {
  LINK_HEAD.lastIndex = 0;
  for (let m = LINK_HEAD.exec(word); m; m = LINK_HEAD.exec(word)) {
    if (!/[a-z]/i.test(text[sh.at(at + m.index) - 1] ?? "")) return m.index;
    LINK_HEAD.lastIndex = m.index + 1;
  }
  return -1;
}

/**
 * Characters a host may hold that URL parsing drops (UTS #46 maps them to nothing: soft hyphen, zero-width
 * spaces and joiners, the byte order mark, variation selectors, the combining grapheme joiner, the Khmer
 * inherent vowels, the Hangul fillers), with every other format character, which `/fushi send` removes from a
 * forward: `evil.<U+00AD>com` reaches `evil.com`. `test/links-code.test.ts` asks this Node's URL parser for
 * every code point it drops from a host, so one a newer Unicode adds fails there.
 */
const INVISIBLE = /\p{Cf}|\p{Variation_Selector}|\u034F|\u17B4|\u17B5|[\u115F\u1160\u3164\uFFA0]/u;

/** `//`, with characters URL parsing drops (`INVISIBLE`) before or between them. Sticky: read at a position. */
const SLASHES = new RegExp(`(?:${INVISIBLE.source})*\\/(?:${INVISIBLE.source})*\\/`, "uy");

/** Whether `text` has `//` at `p` (`SLASHES`). */
function slashesAt(text: string, p: number): boolean {
  SLASHES.lastIndex = p;
  return SLASHES.test(text);
}

/** A text without its invisible characters (`INVISIBLE`), and where each of its positions is in the text. */
interface Shadow {
  text: string;
  /** The text's position of the shadow's character `i` (its end at the shadow's end). */
  at(i: number): number;
  /** The text's position just past the shadow's range ending at `e`. */
  end(e: number): number;
}

/**
 * `text` as the finders read it: without the characters URL parsing drops, so none can hide a host
 * (`evil.<U+FEFF>com`, `README.md.<U+FEFF>com`, sixty soft hyphens in a label). A run of them right after a
 * `?` or `#` stays: a query or fragment of invisible characters alone is still one, which a URL carries
 * (`evil.md?<U+200B>`). There a byte order mark, the one of them JavaScript's `\s` takes for a space (which
 * ends a word), stands as a word joiner, one character for one. What a finder changes is changed in `text`
 * itself, through the positions; whether a link is one the session read is asked of `text` too, so invisible
 * characters in its path count. Every finder also reads the text as written (`asWritten`), and acts on what
 * either reading finds: the copy joins words across the characters it drops, which can hide a link as well.
 */
function shadowOf(text: string): Shadow {
  if (!INVISIBLE.test(text)) return asWritten(text);
  const kept: number[] = [];
  const parts: string[] = [];
  let i = 0;
  let query = false;
  for (const ch of text) {
    const invisible = INVISIBLE.test(ch);
    if (!invisible) query = ch === "?" || ch === "#";
    if (!invisible || query) {
      for (let k = 0; k < ch.length; k++) kept.push(i + k);
      parts.push(ch === "\uFEFF" ? "\u2060" : ch);
    }
    i += ch.length;
  }
  return {
    text: parts.join(""),
    at: (j) => kept[j] ?? text.length,
    end: (e) => (e === 0 ? (kept[0] ?? text.length) : (kept[e - 1] as number) + 1),
  };
}

/**
 * `text` as written, for the finders' reading of it alongside `shadowOf`'s. Its hosts are read with main's
 * character classes (`ANY_LINK_AS_WRITTEN`), so what main's finders found as written is found here too.
 */
function asWritten(text: string): Shadow {
  return { text, at: (i) => i, end: (e) => e };
}

/** A word as links end: a run of anything but whitespace, a closing bracket or a quote. */
const WORD = /[^\s<>"'`)\]]+/g;

/**
 * `word` without the query string and fragment of the bare link in it (`BARE`), if any. The query runs to
 * the word's end, so a word holds at most one: from the first `?` or `#` a bare link ends at.
 */
function stripBare(word: string): string {
  BARE.lastIndex = 0;
  const m = BARE.exec(word);
  return m ? word.slice(0, m.index) : word;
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
// any other is defanged (`hxxps://example[.]com/…`), so no client fetches it. Exact means as written: a
// read link is kept only in the form a URL parser gives it (`keeps`), and only where no autolinker reads
// more into it than the core does (`KEPT_TAIL`). A markdown link whose text isn't its URL shows as
// `text (URL)`, so the owner sees every target. Runs after `stripLinkQueries`.
// A held link's path is scanned too, and a kept one's from where a renderer might end it: a renderer's
// autolinker can end a link earlier than the core does (at a `,`, a `;`, a `|`) and link what follows.
// Inside code, where the adapter says its client neither links nor previews code (`linksInCode: false`),
// links are left as written: nothing fetches them, and the owner would have to copy one out by hand. Code is
// what `codeRanges` (./coderanges.ts) is sure of; anything else is held. The finished text is then read
// again with the same rules, so a later pass can't have turned code into prose.

/** A markdown link: `[text](target)`, the target up to whitespace or the closing parenthesis. */
const MD_LINK = /\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g;

/** What ends a link in text: whitespace, a closing bracket or a quote. */
const END = "\\s<>\"'`)\\]";
/** What ends a link in text, as a pattern that finds it. */
const LINK_END = new RegExp(`[${END}]`, "g");
/**
 * Any `scheme://` and what follows up to a path, query or fragment (`https://host:port`, `ftp://…`, an app's
 * own scheme), but `hxxp` and `hxxps`, which `defang` writes: a defanged link isn't found again, and a host
 * written after them is found as a bare host. A scheme starts after anything but a letter (so not at `xxps`
 * inside `hxxps`), and is at most 32 characters long. Its authority ends before another `scheme://`, which
 * is a link of its own (`https://https://1572395042/x`), and which starts as this one does, after anything
 * but a letter: one that would start mid-label (`evil.com.<19 letters>https://x`) is none, and the authority
 * runs on past it. The rest of the link, up to `END`, is its path. A run of scheme characters longer than a
 * scheme, or one a scheme starts inside, still has its dots defanged (`markRuns`).
 */
const SCHEME_HEAD = String.raw`(?<![a-z])(?!hxxps?:)[a-z][a-z0-9+.-]{0,31}:\/\/(?:(?!(?<![a-z])[a-z][a-z0-9+.-]{0,31}:\/\/)[^${END}/?#])*`;
/**
 * A host label: letters of any script with their combining marks (`भारत`, a decomposed `é`), digits, `_`,
 * and inside it `-`; at most 63 characters, as DNS allows. Characters URL parsing drops are read past
 * (`shadowOf`), wherever they are and however many.
 */
const LABEL = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_-]{0,61}[\p{L}\p{M}\p{N}_])?`;
/**
 * A dotted host whose last label is two letters or more (any script, with their marks) or an IDN's ASCII
 * form (`xn--p1ai`, tried first, so the host is the whole label and not its `xn`), a trailing dot allowed
 * (`SENTENCE_DOTS`). It starts where no label character stands before it, so a host inside a label is found
 * from the label's start; or after 63 label characters, so a run past DNS's 63, which no label can be, hides
 * none (`<64 letters>evil.com`, which main's unbounded labels found); or right after a port, where a link
 * before ends and main's next one started (`a.example:8080evil.example`). With labels and their count held to DNS's
 * limits, a long word costs time in proportion to its length.
 */
const HOST = String.raw`(?:(?<![\p{L}\p{N}_])|(?<=[\p{L}\p{M}\p{N}_-]{63})|(?<=:\d{1,5}))(?:${LABEL}\.){1,126}(?:xn--[a-z0-9-]{1,59}|(?:\p{L}\p{M}{0,8}){2,63})\.?`;
const IPV4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const IPV6 = String.raw`\[[0-9a-f:.]{2,45}\]`;
const PORT = String.raw`(?::\d{1,5})`;
/**
 * Where a link starts, as chat clients link them: a scheme and what follows up to its path, or a bare host:
 * a dotted name (`evil.com`, `evil.рф`, `a_b.evil.com.`) or an IPv4 or IPv6 literal, each with an optional
 * port. Whatever precedes it (`x:`, `@`, `..`), a client may still link the host. Only the start is matched:
 * the path, up to `END` (a `/`, or a non-empty query or fragment, after a bare host), is found from there
 * once per word, so a word with many links in it costs time in proportion to its length.
 */
const ANY_LINK = new RegExp(`(${SCHEME_HEAD})|(${HOST})(${PORT}?)|(${IPV4}|${IPV6})(${PORT}?)`, "giu");
/**
 * `HOST` with main's character classes, for the reading of a text as written (`asWritten`): no combining mark
 * in a label, and a last label of letters alone. A mark ends a label there, as a dropped character does (the
 * Khmer vowels, the variation selectors), so `secret.evil.com<U+17B4>.md` shows `secret.evil.com`; the
 * finders' copy reads labels whole. Bounded as `HOST` is.
 */
const HOST_AS_WRITTEN = String.raw`(?:(?<![\p{L}\p{N}_])|(?<=[\p{L}\p{N}_-]{63})|(?<=:\d{1,5}))(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,61}[\p{L}\p{N}_])?\.){1,126}(?:xn--[a-z0-9-]{1,59}|\p{L}{2,63})\.?`;
/** `ANY_LINK` with `HOST_AS_WRITTEN`: the as-written reading's finder. */
const ANY_LINK_AS_WRITTEN = new RegExp(
  `(${SCHEME_HEAD})|(${HOST_AS_WRITTEN})(${PORT}?)|(${IPV4}|${IPV6})(${PORT}?)`,
  "giu",
);
/**
 * Endings of file names, which look like bare hosts (`README.md`, `config.yaml`, `Node.js`): such a name with
 * no port or path is left alone, and with a line number where the ending is no top-level domain (`notALink`).
 * Any other bare host is held, with or without a path, but for an identifier (`notALink`).
 */
const FILE_ENDINGS = new Set(
  (
    "md txt json yaml yml toml ini cfg conf log csv tsv xml html htm css scss js mjs cjs jsx ts tsx go py rb " +
    "rs java kt swift c h cc cpp hpp cs php pl sh bash zsh fish sql lock env pem pub key crt png jpg jpeg gif " +
    "svg webp pdf zip gz tgz tar bz2 xz dmg pkg exe dll so dylib wasm proto graphql vue svelte dart lua r " +
    "ipynb mdx rst tex bak tmp diff patch plist"
  ).split(" "),
);

/**
 * Names that look like bare hosts but are identifiers or file references, which no chat client links (owner
 * decision 2026-12-20). The evidence is a live check on the chat platform the same day (safeguards §2.5): a
 * post's markdown read back through the API, posts and plain text messages shown in its web client, and a
 * card's markdown, which linked no bare host at all. Three shapes, with no port or path unless named:
 * - a name glued after its last label to an identifier's `_` and then a letter or digit
 *   (`acme.svc.core_conf`, `user.is_admin`): the client linked neither `example.com_x` nor `acme.svc.com_conf`.
 *   Markdown reads such a `_` as part of the word, never as emphasis closing; one that can close it can end a
 *   link (`_a.example.com_` and `a.example.com_.` were linked);
 * - a name holding a `_` whose last label is no top-level domain (`realTld`): `order_sync.sync.throughput`.
 *   A `_` before a host hides nothing: the client links a host right after one, and the `_` part with it
 *   (`x_sync.sync.com`, `a_b.example.com`), but only on a top-level domain it knows;
 * - a file name with a line number or range, `order_info.go:207-215`: a file name's ending (`FILE_ENDINGS`)
 *   that is no top-level domain (`README.md:12` is held), a number where a port would be, and nothing after it
 *   but a sentence's end (`FILE_REF_END`).
 * Never a name where a client could end a host inside it: a `_` in it with no letter or digit on a side
 * (`LOOSE_UNDERSCORE`), or a `-` after what may be a top-level domain (`example.com-x` linked `example.com`).
 * Nor one with `www.` in it (an autolinker may link from there), one right after an `@` (a URL's user, or an
 * email address), or one holding a character URL parsing drops; and in the first and third shapes, none
 * ending in a dot (`a.example.com._x` was linked). `host` and `port` are what the reading `sh` found at
 * `[at, headEnd)`, `pathed` whether a path, query or fragment follows.
 */
function notALink(
  shown: string,
  sh: Shadow,
  at: number,
  headEnd: number,
  host: string,
  port: string,
  pathed: boolean,
): boolean {
  const p = sh.at(at);
  if (/www\./i.test(host) || LOOSE_UNDERSCORE.test(host.replace(/^_+/, ""))) return false;
  // A client can end a host at a `-` inside a label (the client linked `example.com` of `example.com-x`): a label
  // after a dot whose part before its first `-` may be a top-level domain (`a.example.com-b.cd_x`).
  if (
    host.split(".").some((l, i) => i > 0 && l.includes("-") && realTld(l.split("-")[0]?.toLowerCase() ?? ""))
  )
    return false;
  if (INVISIBLE.test(shown.slice(p, sh.end(headEnd)))) return false;
  if (USER_BEFORE.test(shown.slice(Math.max(0, p - 256), p))) return false;
  const dotted = host.endsWith(".");
  const tld = host.replace(/\.$/, "").split(".").at(-1)?.toLowerCase() ?? "";
  if (port) {
    // Not on an ending that is a top-level domain too (`.md`, `.py`, `.sh`): an autolinker links
    // `secret.evil.md:12` with its port (markdown-it does), which the name alone isn't.
    FILE_REF_END.lastIndex = headEnd;
    const domain = ROOT_TLDS.has(tld) || PRIVATE_TLDS.has(tld);
    return !dotted && !domain && FILE_ENDINGS.has(tld) && FILE_REF_END.test(sh.text);
  }
  if (!dotted && identifierAfter(shown, sh, headEnd)) return true;
  // Its last label ends there: `x_a.throughput2` has none of letters alone.
  const ends = !/[\p{L}\p{M}\p{N}]/u.test(sh.text[headEnd] ?? "");
  return ends && !pathed && host.includes("_") && !realTld(tld);
}

/**
 * Whether an identifier's `_` run and a letter or digit follow the reading `sh`'s position `headEnd`, in the
 * reading and in `shown` as written, with no character URL parsing drops among them (a Hangul filler is a
 * letter as written, but `a.example.com_<U+3164>` holds no letter for a URL).
 */
function identifierAfter(shown: string, sh: Shadow, headEnd: number): boolean {
  IDENTIFIER_AFTER.lastIndex = headEnd;
  if (!IDENTIFIER_AFTER.test(sh.text)) return false;
  const from = sh.end(headEnd);
  IDENTIFIER_AFTER.lastIndex = from;
  return IDENTIFIER_AFTER.test(shown) && !INVISIBLE.test(shown.slice(from, IDENTIFIER_AFTER.lastIndex));
}

/** An identifier's `_` run right after a name, then a letter or digit. Sticky: read at a position. */
const IDENTIFIER_AFTER = /_+[\p{L}\p{N}]/uy;

/**
 * A `_` run inside a name with anything but a letter or digit on a side (`a.example.com_-b`, `a_.b`): such a
 * `_` can close emphasis (`_a.example.com_-b.cd_x` links `a.example.com`), and a client may end a link there. A run
 * at the name's start is read off first: it can only open emphasis, which ends no link inside the name.
 */
const LOOSE_UNDERSCORE = /(?:^|[^\p{L}\p{N}_])_|_(?:[^\p{L}\p{N}_]|$)/u;

/**
 * What may follow a file name's line number (`name.go:12`): `-` and the range's last line, then a sentence's
 * marks, then the end, ASCII whitespace or closing punctuation. Sticky: read at a position.
 */
const FILE_REF_END = /(?:-\d{1,5})?[.:,;!?]*(?:$|[ \t\n\r)\]}'"`*~>|])/y;

/**
 * Names some resolver answers or a linkifier may know though the root zone doesn't hold them: the special-use
 * names (`local` for multicast DNS, which the client links, `localhost`, `onion`, `alt`, `internal`, and `test`,
 * `example`, `invalid`) and common private ones.
 */
const PRIVATE_TLDS = new Set(
  "local localhost localdomain onion alt internal test example invalid lan home corp intranet private".split(
    " ",
  ),
);

/**
 * Whether a host's last label (in lower case) may be a top-level domain: two characters or fewer, anything but
 * ASCII letters (an IDN's, its `xn--` form, a fullwidth `ｃｏｍ` that URL parsing maps to `com`), a root zone
 * name (./tlds.ts) or a private one (`PRIVATE_TLDS`).
 */
function realTld(label: string): boolean {
  return label.length <= 2 || !/^[a-z]+$/.test(label) || ROOT_TLDS.has(label) || PRIVATE_TLDS.has(label);
}

/**
 * A link that is a host alone (a scheme, a host and a port at most: no user, path, query or fragment) and
 * ends in dots. Defanged, the dots stay plain when the text after them ends a sentence (`AFTER_SENTENCE`):
 * with the host defanged nothing is left to fetch. Anything else after a dot may continue the host where a
 * client reads more of it than the core does (`secret.evil.<label>/x`), so the dot is defanged with it, as
 * is one followed by a port or a path (`example.org./x`).
 */
const SENTENCE_DOTS = /^((?:[a-z][a-z0-9+.-]*:\/\/)?[^\s/?#@:[\]]+?(?::\d{1,5})?)(\.+)$/iu;

/**
 * What may follow a sentence's final dots: more dots, then the end, ASCII whitespace or closing punctuation.
 * Not `\s`: it holds characters URL parsing drops (`evil.<U+FEFF>com` is `evil.com`). Sticky: read at a
 * position.
 */
const AFTER_SENTENCE = /\.*(?:$|[ \t\n\r)\]}'"!,;?])/y;

/**
 * In a kept link's path, the first character a renderer's autolinker might end the link at: anything but
 * letters, marks, digits, `/`, `.`, `%`, `_` and `-`. What follows is scanned again.
 */
const PATH_BREAK = /[^\p{L}\p{M}\p{N}/.%_-]/u;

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
 * A link no client fetches: `http(s)` as `hxxp(s)`, any other scheme's `://` as `[:]//` and its dots as
 * `[.]` (`www.evil.com://x` would otherwise stay a `www.` link), every dot of the host as `[.]` and an IPv6
 * literal's colons as `[:]`.
 */
export function defang(url: string): string {
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\[[^\]]*\]|[^/?#\s]*)(.*)$/iu.exec(url);
  if (!m) return url;
  const s = m[1]?.toLowerCase();
  const scheme =
    s === undefined
      ? ""
      : s === "http" || s === "https"
        ? `${s.replace("http", "hxxp")}://`
        : `${s.replaceAll(".", "[.]")}[:]//`;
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
 * that isn't a file name's ending, or with a port or path; an IP literal with a port or path; never an
 * identifier or a file name's line, `notALink`), and the links in a defanged link's path. Then each link `extra` (the adapter's) names in what is left, unless it is one
 * the session read. How many links were changed.
 *
 * `linksInCode: false` (the adapter's capability, absent: `true`): the links the core finds inside code
 * (`codeRanges`) stay as written, and a markdown link touching code isn't rewritten. Each pass reads code
 * afresh from the text it is about to change. Link syntax leaves a paragraph with no code, so there a
 * markdown link becomes `text (URL)` even between backticks, and code is found in what that leaves. The
 * adapter's own links are held everywhere, code or not. The passes end with the sweep (`sweepSchemes`): no
 * `://` is left but in code left alone, in a link the session read and in `hxxp(s)://`. Then the finished
 * text goes through the core's passes and the sweep once more, with its own code (`heldAlready`): if that
 * would change anything (a later pass made link syntax that turned code into prose, say), the text is held
 * from the start with code held like the rest.
 */
export function heldLinks(
  text: string,
  read: ReadonlySet<string>,
  extra?: ExtraDetector<string>,
  options: { linksInCode?: boolean } = {},
): { text: string; changed: number } {
  if (options.linksInCode === false) {
    const out = holdAll(text, read, extra, true);
    if (heldAlready(out.text, read)) return out;
  }
  return holdAll(text, read, extra, false);
}

/**
 * Whether the held text `text` holds nothing more: the whole of `heldLinks`'s pipeline (the core's passes,
 * then the sweep), run on it with its own code, leaves it as it is. What `heldLinks` checks its own result
 * with, where it leaves code alone. The sweep is part of it: its own `[.]` can write link syntax that ends a
 * span (`[:]//[.](u " `")`), and a `://` that span held is then outside code, where only the sweep takes it.
 */
export function heldAlready(text: string, read: ReadonlySet<string>): boolean {
  return holdAll(text, read, undefined, true).text === text;
}

/**
 * The core's passes, the adapter's, then the sweep: `heldLinks` with code left alone (`inert`) or held. The
 * spans of the links the session read go along, so the sweep leaves them as they are.
 */
function holdAll(
  text: string,
  read: ReadonlySet<string>,
  extra: ExtraDetector<string> | undefined,
  inert: boolean,
): { text: string; changed: number } {
  const core = holdBoth(text, read, inert);
  let held = core.text;
  let changed = core.changed;
  let kept = core.kept;
  for (const link of adapterLinks(held, extra)) {
    if (keeps(read, link) || keeps(read, `https://${link}`) || keeps(read, `http://${link}`)) continue;
    const r = replaceEach(held, link, defangAny(link), kept);
    changed += r.count;
    held = r.text;
    kept = r.spans;
  }
  const swept = sweepSchemes(held, kept, inert);
  return { text: swept.text, changed: changed + swept.changed };
}

/**
 * The core's passes: markdown links shown with their targets, then every link held, as two readings of the
 * same text find them (`findHeld`): as written (`asWritten`) and the finders' copy (`shadowOf`). A link either
 * finds is held: the copy joins words across the characters it drops, so it can hide a link the text shows
 * (a first label past 63 characters, `secret.evil.com<U+200B>.md` read as a file name) as well as show one
 * the text hides. Each reading marks characters to change; the text is written once, with every mark. The
 * spans of the links the session read, from both readings, as spans of the output.
 */
function holdBoth(
  text: string,
  read: ReadonlySet<string>,
  inert: boolean,
): { text: string; changed: number; kept: Range[] } {
  let changed = 0;
  const shown = replaceOutsideCode(text, MD_LINK, inert, (m) => {
    const label = m[1] as string;
    const target = m[2] as string;
    changed++;
    return label.trim() === target ? target : `${label} (${target})`;
  });
  const found: Found = { marks: new Map(), held: new Set(), heads: [], kept: [] };
  findHeld(shown, read, inert, asWritten(shown), ANY_LINK_AS_WRITTEN, found);
  findHeld(shown, read, inert, shadowOf(shown), ANY_LINK, found);
  let out = "";
  let last = 0;
  // Each marked position, and the length the marks up to it added: where a position lands in the output.
  const at: number[] = [];
  const added: number[] = [];
  for (const p of [...found.marks.keys()].sort((a, b) => a - b)) {
    const s = found.marks.get(p) as string;
    out += shown.slice(last, p) + s;
    last = p + 1;
    at.push(p);
    added.push((added.at(-1) ?? 0) + s.length - 1);
  }
  const moved = (p: number) => {
    const n = countBefore(at, (q) => q < p);
    return p + (n > 0 ? (added[n - 1] as number) : 0);
  };
  // A link one reading kept and the other held isn't kept: no span with a mark in it, or that a held link's
  // head runs into (`…a<U+034F>https://` read without the joiner is one scheme, and the joiner goes).
  const marksBefore = (p: number) => countBefore(at, (q) => q < p);
  const heads = merged(found.heads.sort((a, b) => a.start - b.start || b.end - a.end));
  const headEnds = heads.map((h) => h.end);
  const inHead = (r: Range) => (heads[countBefore(headEnds, (e) => e <= r.start)]?.start ?? r.end) < r.end;
  const unmarked = found.kept.filter((r) => marksBefore(r.start) === marksBefore(r.end) && !inHead(r));
  const kept = merged(unmarked.sort((a, b) => a.start - b.start || b.end - a.end)).map((r) => ({
    start: moved(r.start),
    end: moved(r.end),
  }));
  return { text: out + shown.slice(last), changed: changed + found.held.size, kept };
}

/** `ranges` (sorted by start) with the ones that overlap joined, in order. */
function merged(ranges: readonly Range[]): Range[] {
  const out: Range[] = [];
  for (const r of ranges) {
    const last = out.at(-1);
    if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
    else if (r.start < r.end) out.push({ ...r });
  }
  return out;
}

/**
 * What the readings of `holdBoth` found in a text: the characters to change (a position, what it becomes),
 * where each held link starts, the span of each held link's head, and the spans the links the session read
 * were kept on.
 */
interface Found {
  marks: Map<number, string>;
  held: Set<number>;
  heads: Range[];
  kept: Range[];
}

/**
 * Marks that defang the link head a reading (`sh`, its text `t`) found at `[at, headEnd)`: its scheme
 * (`http(s)` as `hxxp(s)`, another's dots and its `:` bracketed, in lower case), every dot of its host as
 * `[.]` but its last `plain` (a sentence's end), in brackets or not, the colons inside a host's `[…]` (an
 * IPv6 literal's, or up to the host's end where nothing closes it) as `[:]`, and the characters the reading
 * dropped between, gone. A mark is set only where it changes the character. Whether any was.
 */
function markHead(
  shown: string,
  sh: Shadow,
  at: number,
  headEnd: number,
  plain: number,
  marks: Map<number, string>,
): boolean {
  const t = sh.text;
  let changed = false;
  const set = (k: number, s: string) => {
    const p = sh.at(k);
    if (shown[p] === s) return;
    marks.set(p, s);
    changed = true;
  };
  const h = t.slice(at, headEnd);
  // `u`, as the finders read a scheme: `ſ` and the Kelvin sign are letters there too.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(h);
  let k = 0;
  if (scheme) {
    const name = (scheme[1] as string).toLowerCase();
    const web = name === "http" || name === "https";
    const written = web ? name.replace("http", "hxxp") : name;
    for (let i = 0; i < name.length; i++) set(at + i, written[i] === "." ? "[.]" : (written[i] as string));
    if (!web) set(at + name.length, "[:]");
    k = name.length + 3;
  }
  const rest = h.slice(k);
  const hostEnd = rest.search(/[/?#\s]/);
  const host = hostEnd < 0 ? rest : rest.slice(0, hostEnd);
  // Every dot, brackets or not (`https://[evil.com/x` has a host a renderer may link), as `defang` does.
  const dots: number[] = [];
  for (let i = host.indexOf("."); i >= 0; i = host.indexOf(".", i + 1)) dots.push(i);
  for (const i of dots.slice(0, dots.length - plain)) set(at + k + i, "[.]");
  // After a userinfo (`u@[2001:db8::1]`), as a URL reads it.
  const u = host.lastIndexOf("@") + 1;
  if (host.startsWith("[", u)) {
    const close = host.indexOf("]", u);
    // Not a `:` that starts a `://` (`https://[x…aaa://1.2.3.4`, where nothing closes the bracket), with
    // characters URL parsing drops in it or not, as the sweep reads one: that is the sweep's, which brackets
    // the authority after it too.
    for (let i = u + 1; i < (close < 0 ? host.length : close); i++)
      if (host[i] === ":" && !slashesAt(shown, sh.at(at + k + i) + 1)) set(at + k + i, "[:]");
  }
  for (let j = at; j + 1 < headEnd; j++)
    for (let p = sh.at(j) + 1; p < sh.at(j + 1); p++) {
      marks.set(p, "");
      changed = true;
    }
  return changed;
}

/**
 * `text` with each occurrence of `needle` (as `split` finds them) as `repl`, how many there were, and
 * `spans` moved with the text around them: a span loses any part of it an occurrence replaced.
 */
function replaceEach(
  text: string,
  needle: string,
  repl: string,
  spans: readonly Range[],
): { text: string; count: number; spans: Range[] } {
  const at: number[] = [];
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) at.push(i);
  if (at.length === 0) return { text, count: 0, spans: [...spans] };
  const d = repl.length - needle.length;
  // Past every occurrence that ends at or before `p`; inside one, to the end of its replacement (a span's
  // start) or its start (a span's end).
  const moved = (p: number, start: boolean) => {
    const n = countBefore(at, (i) => i + needle.length <= p);
    const i = at[n];
    // A span's start at an occurrence's start loses it too; a span's end there is before it.
    if (i !== undefined && (start ? i <= p : i < p)) return (start ? i + repl.length : i) + n * d;
    return p + n * d;
  };
  const next = spans
    .map((r) => ({ start: moved(r.start, true), end: moved(r.end, false) }))
    .filter((r) => r.start < r.end);
  return { text: text.split(needle).join(repl), count: at.length, spans: next };
}

/** How many of `xs` (in order, `before` true for a prefix of them) come before: a binary search. */
function countBefore(xs: readonly number[], before: (x: number) => boolean): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(xs[mid] as number)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The core's own scheme for a defanged link, just before a `://` (`sweepSchemes`). */
const OWN_SCHEME = /(?:^|[^a-z0-9+.-])hxxps?$/i;

/**
 * The last pass over a held text (safeguards §2.5): every `://` left as `[:]//`, but inside a link the
 * session read (`kept`, the span it was kept on), inside code where code is left alone (`inert`), and in the
 * core's own `hxxp://` and `hxxps://`. Whatever the finders missed (a scheme they don't take, a host or an
 * authority that hid one), no scheme is left for a client to link. It reads the finders' copy (`shadowOf`),
 * which holds every `://` the text as written does, so a character URL parsing drops can't split one either
 * (`https:<U+200B>//`): the whole of it, those characters with it, becomes `[:]//`. The core's own scheme is
 * spared only where both readings show it. A `:/` or a `:\` alone isn't swept: no autolinker links one, and
 * Windows paths and ratios hold them.
 */
function sweepSchemes(
  text: string,
  kept: readonly Range[],
  inert: boolean,
): { text: string; changed: number } {
  const sh = shadowOf(text);
  const t = sh.text;
  let q = t.indexOf("://");
  if (q < 0) return { text, changed: 0 };
  const inCode = codeCursor(inert ? codeRanges(text) : []);
  const inKept = codeCursor(kept);
  let out = "";
  let last = 0;
  let changed = 0;
  for (; q >= 0; q = t.indexOf("://", q + 3)) {
    const from = sh.at(q);
    const to = sh.end(q + 3);
    if (inKept(from, to) === "inside" || inCode(from, to) === "inside") continue;
    // The core's own scheme in both readings: `hxxps<U+200B>://` isn't one as written.
    const own = (s: string, at: number) => OWN_SCHEME.test(s.slice(Math.max(0, at - 6), at));
    if (own(t, q) && own(text, from)) continue;
    out += `${text.slice(last, from)}[:]//`;
    last = to;
    changed++;
    // Its authority's dots too, as a scheme's defang does: no finder took this scheme (one past 32
    // characters, say), so its host may be one they leave (a name ending like a file, `T1Z.evil.com.md`).
    // The core's own `[.]` and `[:]` (a host the finders held) are read past as they are.
    for (let k = q + 3; k < t.length && !AUTHORITY_END.test(t[k] as string); k++) {
      if (t.startsWith("[.]", k) || t.startsWith("[:]", k)) {
        k += 2;
        continue;
      }
      if (t[k] !== ".") continue;
      const p = sh.at(k);
      out += `${text.slice(last, p)}[.]`;
      last = p + 1;
    }
  }
  return { text: out + text.slice(last), changed };
}

/** What ends a URL's authority: what ends a link (`END`), or its path, query or fragment. */
const AUTHORITY_END = new RegExp(`[${END}/?#]`);

/**
 * Whether `url` is one the session read (as `linkKey` gives it), written as `linkKey` writes it up to its
 * query or fragment (safeguards §2.5): a bare host with or without its `/`, and nothing a URL parser would
 * change. `linkKey` resolves dot segments (`/S/../a`, `/./a`, `/%2e%2e/a`), turns `\` into `/`, drops a
 * default port and lowers a scheme's and a host's case, but a fetcher that sends the path as written, or an
 * autolinker that ends the link at the `,` of `/S,/../a`, sends `S` to the read host. Such a link is held.
 */
function keeps(read: ReadonlySet<string>, url: string): boolean {
  const k = canonicalLink(url);
  return k !== undefined && read.has(k);
}

/**
 * `url`'s key (`linkKey`) when it is written as `linkKey` writes it up to its query or fragment, a bare host
 * with or without its `/`; else undefined. The exact form a marked session's reply keeps a known link in
 * (`keeps`), and the only form a pack tool's argument or output is recorded in (src/core/manifests/links.ts).
 */
export function canonicalLink(url: string): string | undefined {
  const k = linkKey(url);
  if (k === undefined) return undefined;
  const q = url.search(/[?#]/);
  const written = q < 0 ? url : url.slice(0, q);
  // `${k}/` is only a bare host's (`linkKey` takes no other `/` off).
  return written === k || written === `${k}/` ? k : undefined;
}

/**
 * What may follow a link the session read, up to ASCII whitespace or the text's end, in this order, each at
 * most once (`tailKept` holds each part to where it may stand):
 * 1. `>`, closing the `<` (not `\<`) right before the link: an autolink links exactly what is between them;
 * 2. a run of `*` (up to 3), or after a bare host with no path a run of `~` (up to 2): emphasis closing;
 * 3. a closing `)`, `"` or `'`;
 * 4. after 1 or 3, a run of `*`, `_` or `~` (up to 3), but no `~` after a quote;
 * 5. a sentence mark: `.` (up to 3), or one of `,;!?:`.
 * markdown-it's linkify and the GFM autolinkers (marked, micromark) leave all of these out of the link, so
 * each links the URL the session read and no more. They take anything else in: marked and micromark link
 * `https://read.example/a)S` whole, and `]`, `>`, a backtick or `S` after a `)` too, which would send `S` to
 * the read host. markdown-it takes in a `_` or `~` right after a link (`/a_`, even as emphasis), a `:` after
 * its path (`/a:`), a run of `*` with no partner before the link, and a mark before another kind (`?!`, `.)`).
 * GFM's whitespace is ASCII, so a no-break or an ideographic space may not end its autolink: only ASCII
 * whitespace ends the run. A `)` after a link that holds a `(` closes it for them, so it may not follow one.
 * Sticky: read at a position.
 */
const KEPT_TAIL =
  /(>)?(\*{1,3}|~{1,2})?([)"'])?(\*{1,3}|_{1,3}|~{1,3})?(\.{1,3}|[,;!?:])?(?:[ \t\n\v\f\r]|$)/y;

/**
 * What stands right before an inline link's destination: `](`, spaces, at most one line break. Read on the
 * text up to a link's start.
 */
const INLINE_DEST = /\]\([ \t]*(?:\r?\n[ \t]*)?$/;
/**
 * What stands right before a link definition's destination: `[label]:` at a line's start (up to three
 * spaces in), spaces, at most one line break. Read on the text up to a link's start.
 */
const DEFINITION_DEST = /(?:^|\n)[ ]{0,3}\[[^\]\n]{1,999}\]:[ \t]*(?:\r?\n[ \t]*)?$/;

/**
 * Marks a link's end may hold that belong to what follows it (`KEPT_TAIL`): the finders take a sentence's
 * `.` or `:`, and emphasis, into the link (`https://read.example/a.`, `**https://read.example/a**`).
 */
const PEEL = /[.,:;!?*_~]+$/u;

/**
 * Whether what follows the read link `link`, at `[at, end)` of `text` (`schemed`: with its scheme), is one
 * `KEPT_TAIL` allows: a `>` only after a `<` right before the link; a run of `*` right after the link only
 * after the same run right before it, opening emphasis (after the start, a space, `(` or a quote), with no
 * `*` in the link, or after a link with no path; a `~` run there only after a bare host
 * with no path; a `:` right after the link or its emphasis only after one with no path; a run after 1 or 3
 * only, and no `~` run after a quote.
 */
function tailKept(text: string, at: number, end: number, link: string, schemed: boolean): boolean {
  // A markdown destination the `[text](URL)` rewrite left (a space or a title before the `)`, a definition):
  // the renderers take every mark up to whitespace into it, so only whitespace, the end, or an inline link's
  // closing `)` may follow.
  const before = text.slice(Math.max(0, at - 1100), at);
  const next = text[end];
  if (next !== undefined && !/[ \t\n\v\f\r]/.test(next)) {
    if (DEFINITION_DEST.test(before)) return false;
    if (INLINE_DEST.test(before) && next !== ")") return false;
  }
  KEPT_TAIL.lastIndex = end;
  const m = KEPT_TAIL.exec(text);
  if (!m) return false;
  const [, angle, emph, close, after, mark] = m;
  const pathless = !/[/?#\\]/.test(link.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""));
  // An escaped `\<` opens no autolink.
  if (angle !== undefined && (text[at - 1] !== "<" || text[at - 2] === "\\")) return false;
  if (emph !== undefined && angle === undefined) {
    // The run before must open emphasis (after the start, a space or an opening mark), so markdown doesn't
    // pair it with an earlier run: `a**b**docs.example.org/a**` leaves the last `**` to markdown-it's link.
    const before = text[at - emph.length - 1];
    const same =
      text.slice(at - emph.length, at) === emph &&
      (before === undefined || /[ \t\n\v\f\r("']/.test(before)) &&
      !link.includes(emph.charAt(0));
    if (emph.startsWith("~") ? schemed || !pathless : !pathless && !same) return false;
  }
  if (close === ")" && link.includes("(")) return false;
  if (after !== undefined && close === undefined && (angle === undefined || emph !== undefined)) return false;
  // markdown-it reads a `~` after a `'` as a letter, and links `/a'~`; not after a quote at all.
  if (after?.startsWith("~") && (close === "'" || close === '"')) return false;
  // Right after the link or its emphasis, markdown-it reads a `:` into a path.
  if (mark === ":" && !angle && !close && !pathless) return false;
  return true;
}

/**
 * One reading's scan (`holdBoth`), every link `finder` finds held from left to right, reading `sh` (the text
 * as written, or the finders' copy): marks that defang a held link's scheme and host, and the scan
 * goes on in its path; a kept one is passed over up to the first character in its path a renderer might end
 * it at (`PATH_BREAK`), its span noted. First, the dots of the run of scheme characters before each `://`
 * (`markRuns`). With `inert`, what lies inside code is left as written.
 */
function findHeld(
  shown: string,
  read: ReadonlySet<string>,
  inert: boolean,
  sh: Shadow,
  finder: RegExp,
  found: Found,
): void {
  const code = inert ? codeRanges(shown) : [];
  markRuns(sh, codeCursor(code), found);
  const inCode = codeCursor(code);
  const kept = readLinks(read);
  const t = sh.text;
  // Where the word at `from` ends (`END`): the same for every position in it, so found once a word.
  let wordEnd = -1;
  const endOf = (from: number) => {
    if (from < wordEnd) return wordEnd;
    LINK_END.lastIndex = from;
    wordEnd = LINK_END.exec(t)?.index ?? t.length;
    return wordEnd;
  };
  const re = new RegExp(finder.source, finder.flags);
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const at = m.index;
    const head = m[0];
    const headEnd = at + head.length;
    const [, schemed, host, port, ip, ipPort] = m;
    const next = t[headEnd] ?? "";
    // A bare host's path: a `/`, or a query or fragment with something in it (`config.yaml?` has none).
    const pathed = next === "/" || ((next === "?" || next === "#") && headEnd + 1 < endOf(headEnd));
    const end = schemed !== undefined || pathed ? endOf(headEnd) : headEnd;
    // A link can't cross into or out of code: it ends at a backtick and at a line's end.
    if (inCode(sh.at(at), sh.end(end)) === "inside") {
      re.lastIndex = end;
      continue;
    }
    // A host right before `://` (`1.https://1572395042/x`, `secret.evil.рф://y`): a scheme may start at its
    // last label, which no scheme took (its first label starts with no ASCII letter). Its labels but the
    // last are defanged, and the scan reads on from the last; the sweep takes a `://` no scheme follows.
    if (host !== undefined && !port && t.startsWith("://", headEnd)) {
      const cut = at + head.lastIndexOf(".") + 1;
      if (markHead(shown, sh, at, cut, 0, found.marks)) found.held.add(sh.at(at));
      found.heads.push({ start: sh.at(at), end: sh.end(cut) });
      re.lastIndex = cut;
      continue;
    }
    if (host !== undefined && !port && !pathed) {
      const tld = host.replace(/\.$/, "").split(".").at(-1)?.toLowerCase() ?? "";
      // A file name ends there (`a.example.md1.2` runs on: no file name), and holds no character URL parsing
      // drops (one that does is a host: `a.example<U+3164>.md`).
      const ends = !/[\p{L}\p{M}\p{N}_-]/u.test(t[headEnd] ?? "");
      if (FILE_ENDINGS.has(tld) && ends && !INVISIBLE.test(shown.slice(sh.at(at), sh.end(headEnd)))) continue;
    }
    if (host !== undefined && notALink(shown, sh, at, headEnd, host, port ?? "", pathed)) {
      // A file reference's line number may start the next link, as a port's digits may (below).
      if (port) re.lastIndex = headEnd - port.length + 1;
      continue;
    }
    // An IP literal alone is left, and the scan reads on from its next character: another may start inside
    // it (`80.5.6.7.8/x`, read from a port's digits, holds `5.6.7.8/x`, which main's finder held).
    if (ip !== undefined && !ipPort && !pathed) {
      re.lastIndex = at + 1;
      continue;
    }
    // Read or not, as written: an invisible character in a path is part of the URL a client asks for.
    if (kept(schemed !== undefined, head, shown, sh.at(at), sh.at(end))) {
      const cut = t.slice(headEnd, end).search(PATH_BREAK);
      re.lastIndex = cut >= 0 ? headEnd + cut : end;
      // Kept up to where the scan reads on: a renderer may end the link there and link what follows.
      found.kept.push({ start: sh.at(at), end: sh.at(re.lastIndex) });
      continue;
    }
    // A host alone keeps the dots that end a sentence after it plain (`SENTENCE_DOTS`).
    AFTER_SENTENCE.lastIndex = end;
    const dots = end === headEnd && AFTER_SENTENCE.test(t) ? SENTENCE_DOTS.exec(head) : null;
    if (markHead(shown, sh, at, headEnd, dots ? (dots[2] as string).length : 0, found.marks))
      found.held.add(sh.at(at));
    found.heads.push({ start: sh.at(at), end: sh.end(headEnd) });
    // A port's digits may start the next link, as main's finder read them: after a scheme it ended at the
    // `[`, `[::1]:201.2.3.4/p` held an IPv4 address with a path. The scan reads on from them.
    const p = port || ipPort;
    if (p) re.lastIndex = headEnd - p.length + 1;
  }
}

/** A scheme's character, as `SCHEME_HEAD` reads one (`u`: `ſ` and the Kelvin sign are letters there too). */
const SCHEME_CHAR = /[a-z0-9+.-]/iu;

/**
 * Marks that defang, in one reading (`sh`), the run of scheme characters right before each `://` outside code
 * (`inCode`): from the run's first letter, every dot as `[.]`, whatever the scan makes of the run. Main read
 * such a run as one scheme of any length, and defanged it as a host when no authority followed. The scan's
 * scheme is at most 32 characters and starts after anything but a letter, and its host must end in a label of
 * letters, so a longer run, or one a shorter scheme starts inside, would keep a host before the `://` that an
 * autolinker links from its `www.` (`www.201.2.3.4<35 letters>:///p`, `…<35 letters>.b:///p`). A run ends
 * at its `://` and starts after the one before, so a text costs time in proportion to its length.
 */
function markRuns(sh: Shadow, inCode: ReturnType<typeof codeCursor>, found: Found): void {
  const t = sh.text;
  for (let q = t.indexOf("://"); q >= 0; q = t.indexOf("://", q + 3)) {
    if (inCode(sh.at(q), sh.end(q + 3)) === "inside") continue;
    let start = q;
    for (let k = q - 1; k >= 0 && SCHEME_CHAR.test(t[k] as string); k--)
      if (/[a-z]/iu.test(t[k] as string)) start = k;
    let changed = false;
    for (let k = start; k < q; k++)
      if (t[k] === ".") {
        found.marks.set(sh.at(k), "[.]");
        changed = true;
      }
    if (changed) found.held.add(sh.at(start));
  }
}

/**
 * Whether the link at `[at, end)` of `text`, starting with `head` (a scheme and host, or a bare host), is
 * one the session read (`keeps`), the marks at its end taken as what follows it (`PEEL`), with only what
 * `KEPT_TAIL` allows after it. Only a link on a host it read can be, so the rest of the link is read only
 * then, and only up to a length a read URL could have: a longer one is held.
 */
function readLinks(
  read: ReadonlySet<string>,
): (schemed: boolean, head: string, text: string, at: number, end: number) => boolean {
  if (read.size === 0) return () => false;
  const hosts = new Set<string>();
  let longest = 0;
  for (const k of read) {
    const h = hostOf(k);
    if (h !== undefined) hosts.add(h);
    longest = Math.max(longest, k.length);
  }
  const most = 2 * longest + 256;
  return (schemed, head, text, at, end) => {
    // A bare link after an `@` (`SECRET@read.example/a`), characters URL parsing drops between or not: where
    // a client writes a scheme before it (a markdown destination), what precedes the `@` is the URL's user.
    if (!schemed && USER_BEFORE.test(text.slice(Math.max(0, at - 256), at))) return false;
    // The marks at its end are what follows it, not the link (`PEEL`): a host's too (`https://read.example:`).
    const bare = head.replace(PEEL, "");
    const h = hostOf(schemed ? bare : `https://${bare}`);
    if (h === undefined || !hosts.has(h) || end - at > most) return false;
    const link = text.slice(at, end).replace(PEEL, "");
    if (!tailKept(text, at, at + link.length, link, schemed)) return false;
    return schemed ? keeps(read, link) : keeps(read, `https://${link}`) || keeps(read, `http://${link}`);
  };
}

/** An `@` right before a bare link, with characters URL parsing drops (`INVISIBLE`) after it or not. */
const USER_BEFORE = new RegExp(`@(?:${INVISIBLE.source})*$`, "u");

/** The host name of `url`, as a URL gives it (lower case, IDN in punycode), or undefined. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Where `[start, end)` lies against `ranges` (from `codeRanges`, in order), asked with starts that never go
 * back: `inside` one, `touching` one, or `outside`. Each range is passed once, so a scan costs time in
 * proportion to the text.
 */
function codeCursor(
  ranges: readonly Range[],
): (start: number, end: number) => "inside" | "touching" | "outside" {
  let i = 0;
  return (start, end) => {
    while (i < ranges.length && (ranges[i] as Range).end <= start) i++;
    const r = ranges[i];
    if (r === undefined || r.start >= end) return "outside";
    return r.start <= start && end <= r.end ? "inside" : "touching";
  };
}

/**
 * `text` with each match of `re` (global) replaced by `f`, except, when `inert`, a match that shares a
 * character with code (`codeRanges`): it stays as written (a rewrite would change the code), and the search
 * goes on from its next character, so a link that starts after it, still inside the match, is found.
 */
function replaceOutsideCode(
  text: string,
  re: RegExp,
  inert: boolean,
  f: (m: RegExpExecArray) => string,
): string {
  const inCode = codeCursor(inert ? codeRanges(text) : []);
  let out = "";
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (inCode(m.index, m.index + m[0].length) !== "outside") {
      re.lastIndex = m.index + 1;
      continue;
    }
    out += text.slice(last, m.index) + f(m);
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

/** The note a session gets when its reply's links were held (safeguards §2.5). */
export const HELD_NOTE =
  "this conversation read outside content, so links it didn't read were defanged (hxxps://example[.]com) and markdown links show their targets";
