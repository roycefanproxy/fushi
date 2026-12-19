// Safeguards §2.5, links inside code: where the adapter says its client neither links nor previews code
// (`Capabilities.linksInCode: false`), a marked session's DM reply leaves dotted names and links inside code
// as written. The core's code detector (`codeRanges`) is small on purpose: ``` fences at column 0 and
// single-backtick spans, and anything that could make a CommonMark or GFM renderer pair or parse otherwise
// leaves the paragraph (or the rest of the text) with no code, so its links stay held. The fixed cases below
// include every input from PR #45's review rounds, which were checked against commonmark.js, markdown-it and
// marked, and the ones a fuzz against those renderers found. A sentence's period after a defanged host stays
// a plain period. Wherever code doesn't render, an adapter shows the reply path's `strict` text instead: the
// same reply held with code treated as prose.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { LARK_CAPABILITIES } from "../src/adapters/lark/adapter.ts";
import { POST_MAX_BYTES, postContent, renderCard, renderMessage } from "../src/adapters/lark/cards.ts";
import type { Capabilities, OutboundMessage } from "../src/core/adapter/contract.ts";
import { planForm } from "../src/core/adapter/forms.ts";
import { codeRanges } from "../src/core/replychecks/coderanges.ts";
import { heldAlready, heldLinks, stripLinkQueries } from "../src/core/replychecks/links.ts";
import * as onMain from "./fixtures/links-main.ts";

const READ = new Set(["https://docs.example.org", "https://blog.example.org/post"]);
/** The reply with code left alone (the adapter's `linksInCode: false`). */
const inert = (t: string, extra?: (t: string) => readonly string[]) =>
  heldLinks(t, READ, extra, { linksInCode: false }).text;
/** The reply as an adapter that doesn't say gets it (Lark's today): code held too. */
const held = (t: string) => heldLinks(t, READ).text;
/** The code `codeRanges` finds in `t`, as text. */
const code = (t: string) => codeRanges(t).map((r) => t.slice(r.start, r.end));

describe("links inside code (safeguards §2.5)", () => {
  it("the report: config keys in inline code stay as typed, and a sentence's period stays a period", () => {
    const reply =
      "Run `fushi config set packSources.acme ./packs/acme` and check `coding.mrCheckMinutes`. Docs: example.org.";
    assert.equal(
      inert(reply),
      "Run `fushi config set packSources.acme ./packs/acme` and check `coding.mrCheckMinutes`. Docs: example[.]org.",
    );
    // Without the capability, code is held as before; the period is still plain.
    assert.equal(
      held(reply),
      "Run `fushi config set packSources[.]acme ./packs/acme` and check `coding[.]mrCheckMinutes`. Docs: example[.]org.",
    );
    assert.equal(heldLinks(reply, READ).changed, 3);
    assert.equal(heldLinks(reply, READ, undefined, { linksInCode: false }).changed, 1);
  });

  it("what counts as code: single-backtick spans that start a word, ``` fences at column 0", () => {
    const cases: Array<[string, string[]]> = [
      ["a `x.y` b", ["`x.y`"]],
      ["(`x.y`), **`x.y`**, _`x.y`_, [`x.y`]", ["`x.y`", "`x.y`", "`x.y`", "`x.y`"]],
      ["`a.b` and `c.d`\nnext `e.f`", ["`a.b`", "`c.d`", "`e.f`"]],
      ["- `x.y`\n> `x.y`\n# `x.y`", ["`x.y`", "`x.y`", "`x.y`"]],
      ["```sh\ncurl https://evil.example/x\n```", ["```sh\ncurl https://evil.example/x\n```"]],
      ["```sh\n```", ["```sh\n```"]],
      // A markdown link inside a fenced block is code too, shown literally (below).
      ["```\n[a](https://evil.example/x)\n```", ["```\n[a](https://evil.example/x)\n```"]],
      // A fence's lines may hold anything but three backticks in a row, at any indent.
      ["```\n  `x` ~~~ <b> | \\\n```", ["```\n  `x` ~~~ <b> | \\\n```"]],
      ["a\r\n```\r\nevil.example\r\n```\r\nb `c.d`", ["```\r\nevil.example\r\n```", "`c.d`"]],
      // Code before something unsure is still code; nothing after it is.
      ["`a.b`\n\n~~~\n`c.d`\n~~~", ["`a.b`"]],
    ];
    for (const [input, want] of cases) assert.deepEqual(code(input), want, input);
  });

  it("what isn't code: anything a CommonMark or GFM renderer could read otherwise", () => {
    const prose: Array<[string, string]> = [
      ["an unclosed fence", "```\nevil.example/x"],
      ["a fence's info string with a backtick", "```a`b\nevil.example\n```"],
      [
        "a fence in a list item, cut short by a less indented line",
        "- step\n  ```\nhttps://evil.example/x\n  ```",
      ],
      ["a fence after a quote marker", "> ```\n> evil.example\n> ```"],
      [
        "review B4: an indented fence closed by an indented line",
        "  ```\na\n  ```\n  https://evil.example/secret\n  ```",
      ],
      ["review B4: a fence after a list marker", "- ```\n  ```\n  https://evil.example/secret\n  ```"],
      ["an indented line that closes the fence early", "```\n  ```\nhttps://evil.example/x\n```"],
      ["three backticks inside a fence", "```\na```b https://evil.example/x\n```"],
      ["a closing line with an info string", "```js\nhttps://evil.example/x\n```js"],
      ["review C: a ~~~ fence", "~~~\nevil.example/x\n~~~"],
      ["review C: a longer fence", "````\n```\nevil.example\n```\n````"],
      ["review C: a double-backtick span", "a ``x `evil.example` y`` b"],
      ["review B1: a lone carriage return", "`a\r\rhttps://evil.example/x`"],
      ["review B2: a backtick without a partner elsewhere", "a [b `https://evil.com/x` `c"],
      ["a run whose partner is on a later line", "`a\nb `evil.example` c`"],
      ["review B3: link syntax around the code", "[x [`y] z](https://evil.example/x) `"],
      ["a markdown link's title", '[a](u "t `x") https://evil.example/data `z`'],
      ["a markdown link's target", "[a](https://evil.example/`x) `y.z`"],
      ["a link definition", "[r]: `https://evil.example/x`"],
      ["review B5: `>` inside a quoted attribute", 'x <b title="> `"> https://evil.example/secret `'],
      ["review B5: `>` inside a comment", "x <!-- > ` --> https://evil.example/secret `"],
      ["review B5: an HTML block in a list item", "- <div>\n  `https://evil.example/secret`"],
      ["an HTML block", "<div>\n`evil.example`\n</div>\n\n`x.y`"],
      ["an autolink around a backtick", "<https://evil.example/`x`> `y.z`"],
      ["review B6: a backtick mid-URL", "https://docs.example.org/`x ` `https://evil.example/secret`"],
      ["a URL running into backticks", "https://evil.example/`x` and evil.example/(`y`)"],
      ["text before the backtick in the same word", "x`evil.example`"],
      [
        "fuzz: a tilde before the backtick (marked reads `~` and backticks as one run)",
        "~`www.evil.example/s`",
      ],
      ["escaped backticks", "\\`evil.example\\`"],
      ["a table", "| `evil.example` | `x` |"],
    ];
    for (const [why, t] of prose) {
      assert.deepEqual(code(t), [], why);
      // Each holds every link it has, as without the capability.
      assert.equal(inert(t), held(t), why);
    }
  });

  it("round 3: tildes, reference links, blank lines", () => {
    const prose: Array<[string, string]> = [
      ["review: a strikethrough across a span (marked)", "~a `https://evil.com/x~ c`"],
      ["review: the ~~ form", "~~a `https://evil.com/x~~ c`"],
      [
        "review: a shortcut reference across a span, defined in another paragraph",
        "[a `b] https://evil.com/x c`\n\n[a `b]: /ok",
      ],
      ["a span holding a bracket", "x `a] https://evil.com/x` y"],
      ["a link definition anywhere", "`https://evil.com/x`\n\n[r]: /ok"],
    ];
    for (const [why, t] of prose) {
      assert.deepEqual(code(t), [], why);
      assert.equal(inert(t), held(t), why);
    }
    // Review: only spaces and tabs make a blank line, so these don't end a paragraph.
    for (const sp of ["\u00a0", "\u3000", "\f", "\v", "\ufeff", "\u2028", "\u2029"]) {
      const t = `\`a\n${sp}\n\`https://evil.example/secret\``;
      assert.deepEqual(code(t), [], JSON.stringify(sp));
      assert.equal(inert(t), held(t), JSON.stringify(sp));
    }
    // A tilde inside a span is fine.
    assert.deepEqual(code("run `cd ~/x.y` now"), ["`cd ~/x.y`"]);
  });

  it("the finished text is read again: a later pass that turns code into prose sends it held", () => {
    // Review: defanging wrote `[.](`, which CommonMark reads as a link whose title swallows the backtick
    // that opened the span, so the URL after it would be prose.
    const a = 'evil.com.(u " `") https://evil.example/secret `';
    assert.deepEqual(code(a), ['`") https://evil.example/secret `']);
    assert.equal(heldAlready('evil[.]com[.](u " `") https://evil.example/secret `', READ), false);
    // Held either way: the fallback writes `hxxps://`; since round 7 the sweep, in the same pass, already
    // defangs the URL that became prose (`https[:]//evil[.]example`), so the check finds nothing left.
    assert.ok(held(a).includes("hxxps://evil[.]example/secret"));
    for (const out of [inert(a), held(a)]) assert.ok(!/https?:\/\/|evil\.example/.test(out), out);
    // Review: the adapter's pass wrote `[intranet]`, and `[intranet](` makes the paragraph uncertain.
    const intranet = (t: string) => t.match(/\bintranet\b/g) ?? [];
    const b = "intranet( `https://evil.example/s`)";
    assert.equal(heldAlready("[intranet]( `https://evil.example/s`)", READ), false);
    assert.ok(heldLinks(b, READ, intranet).text.includes("hxxps://evil[.]example/s"));
    for (const out of [inert(b, intranet), heldLinks(b, READ, intranet).text])
      assert.ok(!/https?:\/\/|evil\.example/.test(out), out);
    // A finished text with nothing more to hold passes, its code as written.
    assert.equal(heldAlready("Run `curl https://evil.example/x`, see evil[.]example.", READ), true);
  });

  it("round 4, A: the final check compares the text, so a markdown link whose text is its target counts", () => {
    // Review: defanging wrote `evil[.]com[.](.)`, and `[.](.)` is a markdown link whose text is its target.
    // The check's own pass rewrote it to `.` without counting a change, so a check that compared counts
    // passed, and the span after it went out as written: `](` leaves no code there, so Lark's plain text
    // showed the URL live.
    const a = "evil.com.(.) `https://evil.example/secret`";
    assert.deepEqual(code(a), ["`https://evil.example/secret`"]);
    assert.equal(heldAlready("evil[.]com[.](.) `https://evil.example/secret`", READ), false);
    assert.equal(inert(a), held(a));
    assert.ok(inert(a).includes("hxxps://evil[.]example/secret"));
    // The rewrite counts as a change too.
    assert.equal(heldLinks("[https://docs.example.org](https://docs.example.org)", READ).changed, 1);
  });

  it("round 4, C: a tilde on another line of the paragraph leaves it with no code", () => {
    // Review: marked reads a strikethrough from a `~` a line above to one inside the span, so the span's
    // backticks are prose there.
    const prose = [
      "~a\n`https://evil.com/x~ c`",
      "~~a\n`https://evil.com/x~~ c`",
      "~a\nb\n`https://evil.com/x~ c`",
      "- ~a\n  `https://evil.com/x~ c`",
    ];
    for (const t of prose) {
      assert.deepEqual(code(t), [], t);
      assert.equal(inert(t), held(t), t);
      assert.ok(inert(t).includes("hxxps://evil[.]com/x"), t);
    }
    // A tilde in another paragraph doesn't reach: a strikethrough ends with its paragraph.
    assert.deepEqual(code("~a\n\n`x.y`"), ["`x.y`"]);
  });

  it("round 4, D: a URL with an empty authority is defanged", () => {
    // Review: browsers read `https:///evil%2ecom/secret` as `https://evil.com/secret`.
    const cases: Array<[string, string, string]> = [
      ["https:///evil%2ecom/secret", "hxxps:///evil%2ecom/secret", "evil.com"],
      ["https:///localhost/secret", "hxxps:///localhost/secret", "localhost"],
      ["see http:///evil%2ecom/s.", "see hxxp:///evil%2ecom/s.", "evil.com"],
    ];
    for (const [input, want, host] of cases) {
      assert.equal(new URL(input.replace(/^see /, "")).hostname, host, input);
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("round 4, E: characters URL parsing drops hide no host, wherever they are and however many", () => {
    // Review: soft hyphens, zero-width spaces and byte order marks, which URL parsing drops from a host,
    // hid it at a label's start, past a label's 63 characters, and in a 2-label host.
    const cases: Array<[string, string, string]> = [
      ["evil.\ufeffcom/x", "evil[.]com/x", "evil.com"],
      ["evil.\u00adcom/secret", "evil[.]com/secret", "evil.com"],
      ["evil.\u200bcom/secret", "evil[.]com/secret", "evil.com"],
      [`evil${"\u00ad".repeat(60)}.com/secret`, "evil[.]com/secret", "evil.com"],
      [`evil.${"\ufeff".repeat(200)}com/secret`, "evil[.]com/secret", "evil.com"],
      ["\u200bevil\u00ad.\u2060c\u00ado\ufeffm/secret", "\u200bevil[.]com/secret", "evil.com"],
      // A punycode TLD, the invisible character at its start.
      ["evil.\u00adxn--p1ai/secret", "evil[.]xn--p1ai/secret", "evil.xn--p1ai"],
      ["https://evil.\ufeffcom/x", "hxxps://evil[.]com/x", "evil.com"],
    ];
    for (const [input, want, host] of cases) {
      // Each is a live link without the fix: URL parsing reads the host without them.
      assert.equal(new URL(input.startsWith("https://") ? input : `https://${input}`).hostname, host, input);
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
    // A punycode last label is the host's whole label: a link the session read on one is kept, and one it
    // didn't is defanged whole, a sentence's period left plain.
    const puny = new Set(["https://evil.xn--p1ai/cart"]);
    assert.equal(heldLinks("evil.xn--p1ai/cart", puny).text, "evil.xn--p1ai/cart");
    assert.equal(heldLinks("see evil.xn--p1ai/other.", puny).text, "see evil[.]xn--p1ai/other.");
    assert.equal(heldLinks("see www.xn--p1ai.", puny).text, "see www[.]xn--p1ai.");
    // A read link stays only as written: an invisible character in its path is part of the URL a client
    // asks for (`/po%E2%80%8Bst`), so it could carry data.
    assert.equal(held("https://blog.example.org/po\u200bst"), "hxxps://blog[.]example[.]org/po\u200bst");
    assert.equal(held("https://blog.example.org/post\u200b"), "hxxps://blog[.]example[.]org/post\u200b");
    // A query or fragment of invisible characters alone is still one: stripped (§3), with what ends it.
    assert.equal(
      stripLinkQueries("see evil.md?\u200b\u200c and evil.com/x#\u200b or https://docs.example.org/?q\u200b")
        .text,
      "see evil.md and evil.com/x or https://docs.example.org/",
    );
  });

  it("round 5, A: an invisible character glued before a scheme or `www.` still lets the link lose its query", () => {
    // Review: the finders' copy without the character read `x<U+200B>https://` as `xhttps://`, where no
    // link starts, and the bare-host fallback takes no port, IP or dotless host. Main stripped these. It
    // matters where links are only stripped: group replies, `post_to_group`, `/fushi send`.
    const cases: Array<[string, string]> = [
      ["see x\u200bhttps://1.2.3.4/p?q=SECRET", "see x\u200bhttps://1.2.3.4/p"],
      ["x\u200bhttps://evil.com:8080/p?q=SECRET", "x\u200bhttps://evil.com:8080/p"],
      ["x\u200bwww.evil.com:8080/p?q=SECRET", "x\u200bwww.evil.com:8080/p"],
      ["x\u200bhttps://intranet/p?q=SECRET", "x\u200bhttps://intranet/p"],
      ["x\u2060https://intranet/p#SECRET", "x\u2060https://intranet/p"],
      ["x\u00ad\ufeffhttps://intranet:8443/p?q=SECRET", "x\u00ad\ufeffhttps://intranet:8443/p"],
    ];
    for (const [input, want] of cases) assert.equal(stripLinkQueries(input).text, want, input);
  });

  it("round 5, B: a byte order mark right after `?` or `#` is part of the query", () => {
    // Review: U+FEFF is whitespace to JavaScript's `\s`, so it ended the word right after the `?`, and the
    // query looked empty. URL parsing keeps it in the query (`?%EF%BB%BFsecret`).
    const cases: Array<[string, string]> = [
      ["evil.com?\ufeffsecret", "evil.com"],
      ["evil.md?\ufeff", "evil.md"],
      ["evil.md#\ufeffsecret", "evil.md"],
      ["https://docs.example.org/p?\ufeffsecret", "https://docs.example.org/p"],
      ["docs.example.org?\ufeff\ufeffsecret", "docs.example.org"],
    ];
    for (const [input, want] of cases) assert.equal(stripLinkQueries(input).text, want, input);
    // A marked session's DM: stripped first, then held. An IPv4 address loses its query too (owner decision
    // 2026-12-20), and alone is left, as on main; with a path it is a link, defanged.
    const dm = (t: string) => heldLinks(stripLinkQueries(t).text, READ).text;
    assert.equal(dm("see evil.md?\ufeffsecret"), "see evil.md");
    assert.equal(dm("see docs.example.org?\ufeffsecret"), "see docs.example.org");
    assert.equal(dm("see 1.2.3.4?\ufeffsecret"), "see 1.2.3.4");
    assert.equal(dm("see 1.2.3.4/p?\ufeffsecret"), "see 1[.]2[.]3[.]4/p");
  });

  it("round 5, C: every character URL parsing drops from a host is read past", () => {
    // Review: the Khmer inherent vowels (U+17B4, U+17B5) are combining marks, not format characters, and
    // UTS #46 drops them. Every code point this Node's URL parser drops from a host is checked, so a newer
    // ICU that drops more fails here: each hides no host, even at a TLD's start. ASCII tab, LF and CR are
    // dropped too, but they end a word for every renderer.
    const dropped: number[] = [];
    const skip = /\p{Cn}|\p{Co}|\p{Cs}/u;
    for (let c = 0x80; c <= 0x10ffff; c++) {
      const ch = String.fromCodePoint(c);
      if (skip.test(ch)) continue;
      try {
        if (new URL(`https://a${ch}b.example/`).hostname === "ab.example") dropped.push(c);
      } catch {}
    }
    assert.ok(dropped.includes(0x00ad) && dropped.includes(0x17b4) && dropped.includes(0xfeff));
    const missed = dropped.filter((c) => held(`evil.${String.fromCodePoint(c)}com/x`) !== "evil[.]com/x");
    assert.deepEqual(
      missed.map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`),
      [],
    );
    assert.equal(
      held("see evil.\u17b4com/x and evil\u17b5.example/y"),
      "see evil[.]com/x and evil[.]example/y",
    );
  });

  it("round 5 and 6, D: a host right before `://` is defanged, and doesn't swallow the scheme", () => {
    // Review (on main too): in `1.https://1572395042/SECRET` the host finder took `1.https`, and what was
    // left had no scheme or dotted host, so the URL renderers link stayed live. So did a first label that
    // starts with no ASCII letter, and hex or dotless hosts. Round 6: reading on for a scheme left the host
    // itself live where none was found (`secret.evil.рф://y`, which markdown-it links), so its labels but the
    // last are defanged first, then the scan reads on from the last.
    const cases: Array<[string, string]> = [
      ["see 1.https://1572395042/SECRET", "see 1[.]hxxps://1572395042/SECRET"],
      ["see \u00e9.https://1572395042/SECRET", "see \u00e9[.]hxxps://1572395042/SECRET"],
      ["see 1.https://0x7f.1/SECRET", "see 1[.]hxxps://0x7f[.]1/SECRET"],
      ["see 1.https://intranet/SECRET", "see 1[.]hxxps://intranet/SECRET"],
      ["see 1.HTTP://intranet/SECRET", "see 1[.]hxxp://intranet/SECRET"],
      ["see 1.ftp://intranet/SECRET", "see 1[.]ftp[:]//intranet/SECRET"],
      ["see 1.2.https://intranet/SECRET", "see 1[.]2[.]hxxps://intranet/SECRET"],
      ["see 1.b.https://intranet/S", "see 1[.]b[.]hxxps://intranet/S"],
      // Round 6: no scheme after the host; its last label is no ASCII scheme, or one too long.
      ["see secret.evil.\u0440\u0444://y", "see secret[.]evil[.]\u0440\u0444[:]//y"],
      ["see secret.evil.\u4e2d\u56fd://y", "see secret[.]evil[.]\u4e2d\u56fd[:]//y"],
      [`see secret.${"a".repeat(40)}://y`, `see secret[.]${"a".repeat(40)}[:]//y`],
      ["see secret.\u00e9vil.example://y", "see secret[.]\u00e9vil[.]example[:]//y"],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("a run of scheme characters right before `://` has its dots defanged from its first letter, scheme or not", () => {
    // The frozen-main property's counterexample (v0.3.36's release run): main read `www.201.2.3.4<35 letters>`
    // as one scheme and, with no authority after its `://`, defanged it as a host. Here a scheme is at most 32
    // characters and a host ends in letters, so nothing took the run, the sweep bracketed the `://` alone, and
    // marked linked the `www.` host. A shorter scheme starting inside the run (`.b`, `+ftp`, `-https`) left
    // the rest of it the same way, and so did a host found inside it.
    const a = (n: number) => "a".repeat(n);
    const cases: Array<[string, string]> = [
      [`www.201.2.3.4${a(35)}:///p \`\``, `www[.]201[.]2[.]3[.]4${a(35)}[:]///p \`\``],
      [`www.201.2.3.4${a(35)}.b:///p`, `www[.]201[.]2[.]3[.]4${a(35)}[.]b[:]///p`],
      [`www.201.2.3.4${a(35)}+ftp:///p`, `www[.]201[.]2[.]3[.]4${a(35)}+ftp[:]///p`],
      [`www.201.2.3.4${a(35)}-https:///p`, `www[.]201[.]2[.]3[.]4${a(35)}-hxxps[:]///p`],
      [`x.201.2.3.4${a(35)}:///p`, `x[.]201[.]2[.]3[.]4${a(35)}[:]///p`],
      [`www.a1.b2${a(35)}:///p`, `www[.]a1[.]b2${a(35)}[:]///p`],
      [`www.1.2.3.4${a(35)}+y.com-${a(40)}://x`, `www[.]1[.]2[.]3[.]4${a(35)}+y[.]com-${a(40)}[:]//x`],
      // A link the session read after the run stays as it is; the run before it doesn't.
      [
        `www.201.2.3.4${a(35)}-https://docs.example.org`,
        `www[.]201[.]2[.]3[.]4${a(35)}-https://docs.example.org`,
      ],
      // With a real last label the host finder takes it (markdown-it links `www.201.2.3.4acme.example.com`).
      ["www.201.2.3.4acme.example.com:///p", "www[.]201[.]2[.]3[.]4acme[.]example[.]com[:]///p"],
      // From the first letter: digits and dots before it are no scheme's (an IP literal alone is left).
      [`201.2.3.4${a(35)}:///p`, `201.2.3.4${a(35)}[:]///p`],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
      assert.equal(heldAlready(want, READ), true, want);
    }
    // Inside code left alone, the run is too; held with code, it isn't.
    const span = `run \`www.201.2.3.4${a(35)}:///p\``;
    assert.equal(inert(span), span);
    assert.equal(held(span), `run \`www[.]201[.]2[.]3[.]4${a(35)}[:]///p\``);
  });

  it("round 6, 2: a scheme inside a held link's authority is a link of its own (on main too)", () => {
    // Review: the authority ran up to the next `/`, so it took in the next `https:`, and the URL after it
    // stayed live: both renderers linked `https://1572395042/SECRET`.
    const cases: Array<[string, string]> = [
      ["see https://https://1572395042/SECRET", "see hxxps://hxxps://1572395042/SECRET"],
      ["see https://a:https://1572395042/S", "see hxxps://a:hxxps://1572395042/S"],
      ["see ftp://https://1572395042/S", "see ftp[:]//hxxps://1572395042/S"],
      ["see https://x.example@https://1572395042/S", "see hxxps://x[.]example@hxxps://1572395042/S"],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("round 6, 3: the finished text keeps no `://` but in code, in a link the session read, and in hxxp(s)", () => {
    // The backstop: whatever the finders miss, no scheme is left for a client to link. A scheme no finder
    // takes (not ASCII, or over 32 characters) shows it.
    const long = "a".repeat(40);
    assert.equal(
      held(`see \u0440\u0444://1572395042/S and ${long}://x`),
      `see \u0440\u0444[:]//1572395042/S and ${long}[:]//x`,
    );
    // Review of round 6: the sweep reads the finders' copy too, so a character URL parsing drops can't split
    // a `://` the finders missed (a scheme run past 32 letters).
    const run = "a".repeat(30);
    for (const sep of [":\u200b//", ":/\u200b/", ":\u00ad/\ufeff/"]) {
      const input = `see ${run}https${sep}1572395042/S`;
      assert.equal(held(input), `see ${run}https[:]//1572395042/S`, JSON.stringify(input));
      assert.equal(inert(input), `see ${run}https[:]//1572395042/S`, JSON.stringify(input));
    }
    // A read link keeps its scheme; the core's own hxxps:// stays; inside code, as written where the client
    // doesn't link code, and swept with the rest in the strict copy.
    const t = "Read https://docs.example.org then `\u0440\u0444://1572395042/S` and https://evil.example/x";
    assert.equal(
      inert(t),
      "Read https://docs.example.org then `\u0440\u0444://1572395042/S` and hxxps://evil[.]example/x",
    );
    assert.equal(
      held(t),
      "Read https://docs.example.org then `\u0440\u0444[:]//1572395042/S` and hxxps://evil[.]example/x",
    );
    // A read link is spared up to where the scan reads on (a renderer may end it there): a read URL with a
    // host after its `,` stays whole, but a `://` after its query's `?` is swept.
    const read = new Set([...READ, "https://docs.example.org/q,evil.com/s"]);
    assert.equal(
      heldLinks("https://docs.example.org/q,evil.com/s", read).text,
      "https://docs.example.org/q,evil[.]com/s",
    );
    assert.equal(held("see https://docs.example.org?qрф://x"), "see https://docs.example.org?qрф[:]//x");
  });

  it("round 7, 1: a word joined on across a dropped character hides no link", () => {
    // Review: the finders' copy joined `aaa…<U+FEFF>evil.com` into a 64-character first label, and
    // `_<U+200B>evil.com` into a word where no link starts; main stripped and held these.
    const a = "a".repeat(60);
    const strips: Array<[string, string]> = [
      [`${a}\ufeffevil.example/p?q=SECRET`, `${a}\ufeffevil.example/p`],
      [`${a}\u200bevil.example/p?q=SECRET`, `${a}\u200bevil.example/p`],
      ["_\u200bevil.example/p?q=SECRET", "_\u200bevil.example/p"],
      ["_\ufeffevil.example/p?q=SECRET", "_\ufeffevil.example/p"],
    ];
    for (const [input, want] of strips)
      assert.equal(stripLinkQueries(input).text, want, JSON.stringify(input));
    const holds: Array<[string, string]> = [
      [`${a}\u200bevil.example/SECRET`, `${a}\u200bevil[.]example/SECRET`],
      [`${a}\ufeffevil.example/SECRET`, `${a}\ufeffevil[.]example/SECRET`],
      // The copy reads `_evil.com` whole: the dropped character goes with the defanged host.
      ["_\u200bevil.example/SECRET", "_evil[.]example/SECRET"],
    ];
    for (const [t, want] of holds) {
      assert.equal(held(t), want, JSON.stringify(t));
      assert.equal(inert(t), want, JSON.stringify(t));
    }
  });

  it("round 7, 2: a file ending joined on across a dropped character doesn't make a host a file name", () => {
    // Review: `secret.evil.com<U+200B>.md` read `secret.evil.com.md` in the finders' copy, a file name's
    // ending, so the host was left; main defanged `secret.evil.com`. As written, read with main's character
    // classes, a format character or a dropped mark ends the label; and a name holding a character URL
    // parsing drops is no file name, so the copy holds `secret.evil.com.md` whole, the character gone.
    for (const c of ["\ufeff", "\u200b", "\u00ad", "\u17b4", "\ufe0f", "\u034f", "\u3164", "\u115f"]) {
      const t = `see secret.evil.com${c}.md`;
      assert.equal(held(t), "see secret[.]evil[.]com[.]md", JSON.stringify(t));
      assert.equal(inert(t), "see secret[.]evil[.]com[.]md", JSON.stringify(t));
    }
    // A file name as written stays one.
    assert.equal(held("see README.md and notes.md."), "see README.md and notes.md.");
    // The copy drops a dropped character from the host it defangs.
    assert.equal(held("see https://evil\u17b4.example/x"), "see hxxps://evil[.]example/x");
  });

  it("round 7: what the guard against main found, and a combining mark, as fixed cases", () => {
    // Each a text main held or stripped that a reading here let through, found by the guard below.
    const dm = (t: string) => heldLinks(stripLinkQueries(t).text, READ).text;
    const a = "a".repeat(60);
    const cases: Array<[string, string]> = [
      // A run past 63 label characters: a host may start inside it.
      [`T1Z.evil.com${a}T2Z.evil.com`, `T1Z[.]evil[.]com${a}T2Z[.]evil[.]com`],
      // A host right after a port, where main's next match started.
      ["T1Z.evil.com:8080T2Z.evil.com", "T1Z[.]evil[.]com:8080T2Z[.]evil[.]com"],
      // A query after a last label of 64 letters: stripped, as main's pattern took any length.
      [`T1Z.evil.${"c".repeat(64)}?q=Q1Z`, `T1Z[.]evil[.]${"c".repeat(64)}`],
      // A scheme past 32 characters, before a name ending like a file: the sweep takes its authority too.
      [`${a}ftp://T1Z.evil.md`, `${a}ftp[:]//T1Z[.]evil[.]md`],
      // A name holding a character URL parsing drops is no file name, before a fragment or query cut too.
      ["T1Z.evil.com.md\u3164#T2Z.evil.com", "T1Z[.]evil[.]com[.]md\u3164"],
      ["T1Z.evil.com.md\u3164?T2Z.evil.com", "T1Z[.]evil[.]com[.]md\u3164"],
      // A name that runs on past its ending is no file name.
      ["T1Z.evil.com.md1.2.3.4", "T1Z[.]evil[.]com[.]md1.2.3.4"],
      // The sweep reads past the core's own `[.]` in an authority, and brackets no dot twice.
      [
        `${a}https://docs.example.orgT1Z.evil.com,T2Z.evil.com.md`,
        `${a}https[:]//docs[.]example[.]orgT1Z[.]evil[.]com,T2Z[.]evil[.]com[.]md`,
      ],
      // A combining mark ends a label as written, with main's classes, so the name isn't a file name there.
      ["see secret.evil.com\u0301.md", "see secret[.]evil[.]com\u0301.md"],
      // A read link one reading kept and the other held isn't spared by the sweep.
      [
        "1572395042https://docs.example.org\ufeffhttps://x",
        "1572395042hxxps[:]//docs[.]example[.]orghxxps[:]//x",
      ],
      // The core's own scheme is spared only where both readings show it.
      ["see hxxps\u200b://1572395042/S", "see hxxps\u200b[:]//1572395042/S"],
    ];
    for (const [input, want] of cases) assert.equal(dm(input), want, JSON.stringify(input));
  });

  it("round 8, 1: an authority that opens with `[` has its dots defanged, as main's did", () => {
    // Review: a held link whose authority started with `[` had only the colons in its brackets defanged,
    // so `evil.com/secret` stayed a live host; main defanged the dots of every host.
    const cases: Array<[string, string]> = [
      ["https://[evil.com/secret", "hxxps://[evil[.]com/secret"],
      ["https://[evil.com]/secret", "hxxps://[evil[.]com]/secret"],
      ["https://[::ffff:1.2.3.4/secret", "hxxps://[[:][:]ffff[:]1[.]2[.]3[.]4/secret"],
      ["https://[::ffff:1.2.3.4]/secret", "hxxps://[[:][:]ffff[:]1[.]2[.]3[.]4]/secret"],
      ["see [::ffff:1.2.3.4]:8080/x", "see [[:][:]ffff[:]1[.]2[.]3[.]4]:8080/x"],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("round 8, 2: the final check runs the whole pipeline, the sweep too", () => {
    // Review: the sweep bracketed the dot after a `://` it swept, which wrote `[.](u " `")`, a markdown link
    // whose title swallows the backtick that opened a span; the URL that span held became prose. The final
    // check ran the finders alone, which take neither a scheme past 32 letters nor a dotless one, so the
    // span went out as written: the URL after it live, and a raw `://` outside code.
    const a = "a".repeat(35);
    const cases: Array<[string, string]> = [
      [`://.(u " \`") ${a}://evil.md \``, `[:]//[.](u " \`") ${a}[:]//evil[.]md \``],
      ['://.(u " `") 1://1572395042/s `', '[:]//[.](u " `") 1[:]//1572395042/s `'],
    ];
    for (const [input, want] of cases) {
      assert.equal(code(input).length, 1, input);
      assert.equal(inert(input), want, input);
      assert.equal(held(input), want, input);
    }
    assert.equal(heldAlready(`[:]//[.](u " \`") ${a}://evil.md \``, READ), false);
    assert.equal(heldAlready('[:]//[.](u " `") 1://1572395042/s `', READ), false);
  });

  it("round 8, 3: a scheme inside an authority starts only after a non-letter, as the finder's does", () => {
    // Review: the authority ended before any run of up to 32 scheme characters and a `://`, even one that
    // starts mid-label, where no finder takes a scheme; so `https://evil.com.<19 letters>https://x` ended
    // after its `e`, and `evil.com` stayed live. Main defanged it.
    const a = "a".repeat(19);
    const cases: Array<[string, string]> = [
      [`https://evil.com.${a}https://x`, `hxxps://evil[.]com[.]${a}https[:]//x`],
      [`ftp://evil.com.${a}https://x`, `ftp[:]//evil[.]com[.]${a}https[:]//x`],
      [`https://u@evil.com.${a}https://x`, `hxxps://u@evil[.]com[.]${a}https[:]//x`],
      [`https://evil.com.${"a".repeat(40)}https://x`, `hxxps://evil[.]com[.]${"a".repeat(40)}https[:]//x`],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("round 8: what the wider guard found, as fixed cases", () => {
    // Each a text main held that the code let through, found by the guard below once it drew brackets,
    // ports and runs of letters.
    const a = "a".repeat(35);
    const cases: Array<[string, string]> = [
      // A port's digits may start the next link: main read `201.2.3.4/p` after a scheme it ended at `[`.
      [`${a}://[::1]:201.2.3.4/p`, `${a}[:]//[[:][:]1]:201[.]2[.]3[.]4/p`],
      // An IP literal alone is passed one character at a time, so one starting inside it is found.
      ["1.2.3.4:80.5.6.7.8/x", "1[.]2[.]3[.]4:80.5[.]6[.]7[.]8/x"],
      // A read link one reading kept and the other read inside a held link's head isn't spared, though no
      // mark falls in it: the joiner goes with that head, and the link is glued to its letters.
      [
        `ftp://T1Z.evil.com.${"a".repeat(28)}\u034fhttps://docs.example.org`,
        `ftp[:]//T1Z[.]evil[.]com[.]${"a".repeat(28)}https[:]//docs[.]example[.]org`,
      ],
      // Where nothing closes a `[`, the `:` of a `://` after it is the sweep's, which brackets its authority.
      [
        `ftp://[T1Z.evil.com\ufeff${a}://[::ffff:202.2.3.4]`,
        `ftp[:]//[T1Z[.]evil[.]com${a}[:]//[::ffff:202[.]2[.]3[.]4]`,
      ],
    ];
    for (const [input, want] of cases) {
      const stripped = stripLinkQueries(input).text;
      assert.equal(heldLinks(stripped, READ).text, want, JSON.stringify(input));
      assert.equal(
        heldLinks(stripped, READ, undefined, { linksInCode: false }).text,
        want,
        JSON.stringify(input),
      );
    }
    // Left as it is, unlike main: a label over 63 characters, which no DNS name holds, so nothing fetches a
    // host through its dots. Main's unbounded labels read one host through it; the code's read one after it.
    const long = `see 201.2.3.4${"a".repeat(60)}T2Z.evil.com`;
    assert.equal(held(long), `see 201.2.3.4${"a".repeat(60)}T2Z[.]evil[.]com`);
  });

  it("round 8, review of 6812245: schemes the finder reads, split `://`, userinfo before `[`, `]:` and fences", () => {
    // 1. The finder reads `\u017f` (U+017F) and the Kelvin sign as scheme letters (`/iu`); the head's own pattern
    //    lacked `u`, so the scheme was taken for the host and its authority left as written.
    // 2. A `:` before an invisible character and `//` is a `://` (the sweep reads past those characters), so it
    //    is left to the sweep there too; and the host after a userinfo (`u@[…]`) has its colons defanged.
    for (const [input, want] of [
      ["see http\u017f://[::1]/secret", "see http\u017f[:]//[[:][:]1]/secret"],
      ["see http\u017f://[::ffff:1.2.3.4]/secret", "see http\u017f[:]//[[:][:]ffff[:]1[.]2[.]3[.]4]/secret"],
      // Lowercased, as every scheme the head defangs is.
      ["see \u212aftp://[::1]/secret", "see kftp[:]//[[:][:]1]/secret"],
      ["see https://[1:\u200b//evil.sh", "see hxxps://[1[:]//evil[.]sh"],
      ["see https://[1:/\u200b/evil.sh", "see hxxps://[1[:]//evil[.]sh"],
      ["see https://u@[2001:db8::1]/secret", "see hxxps://u@[2001[:]db8[:][:]1]/secret"],
    ] as const) {
      assert.equal(held(input), want, JSON.stringify(input));
      assert.equal(inert(input), want, JSON.stringify(input));
      assert.equal(heldAlready(want, READ), true, JSON.stringify(want));
    }
    for (const input of ["see www.evil.com.\u017f://x...", "see evil.com.\u017f://x.."]) {
      const out = held(input);
      assert.ok(!/evil\.com/.test(out), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      assert.equal(heldAlready(out, READ), true, JSON.stringify(out));
    }
    // 3. marked reads a link definition whose label or title runs over lines, through a fence, so a `]:`
    //    leaves the text with no code at all, fences too, where a line outside them starts with `[`.
    const t = '[a]: /u "\n```\n"\nhttps://evil.example/secret\n```';
    assert.deepEqual(code(t), []);
    assert.ok(inert(t).includes("hxxps://evil[.]example/secret"), inert(t));
    assert.deepEqual(code("```\nx\n```\n\n[a\n```\nb]: /u"), []);
  });

  it("a `]:` leaves fences alone unless a link definition could start outside them", () => {
    // A definition starts only on a line that opens with `[` once its quote and list markers and indentation
    // are off; marked reads one so across a fence after it. Without such a line outside the fences, a `]:`
    // (an index signature, a slice) leaves the fences code. Inline spans stay off: a definition can turn
    // brackets in any paragraph into a link.
    const fence = (body: string, info = "") => `\`\`\`${info}\n${body}\n\`\`\``;
    const kept: Array<[string, string, string]> = [
      [
        "a TypeScript index signature",
        "Hosts by name, see https://evil.example/y:\n",
        fence(
          'type Hosts = {\n  [k: string]: number;\n};\nconst h: Hosts = { "https://evil.example/x": 1 };',
          "ts",
        ),
      ],
      ["a Python slice", "", fence('for x in a[1:]:\n    fetch("https://evil.example/x")', "py")],
      [
        "a `]:` mid-line outside the fences",
        "`a[1:]:` fails, a[1:]: too\n\n",
        fence("https://evil.example/x"),
      ],
      ["a definition inside a fence", "", fence('[a]: /u "\nhttps://evil.example/x')],
    ];
    for (const [why, before, block] of kept) {
      const t = before + block;
      assert.deepEqual(code(t), [block], why);
      // The fence's link is left as written; one outside it is held.
      const out = inert(t);
      assert.ok(out.endsWith(block), `${why}: ${out}`);
      assert.ok(!out.slice(0, -block.length).includes("evil.example"), `${why}: ${out}`);
      assert.equal(heldAlready(out, READ), true, why);
    }
    // No spans with a `]:` anywhere, fences or not.
    const spans = "Run `curl https://evil.example/s` first.\n\n";
    assert.deepEqual(code(spans + fence("x = a[1:]:")), [fence("x = a[1:]:")]);
    assert.deepEqual(code(`${spans}x = a[1:]:`), []);
    assert.ok(inert(spans + fence("x = a[1:]:")).includes("hxxps://evil[.]example/s"));
    // A line outside the fences where a definition could start (one that starts with `[`; the next test has
    // those that can't be one), before the fence or after it, in a quote or a list item, at any indent: no code
    // at all.
    const lead = [
      "",
      " ",
      "   ",
      "    ",
      "\t",
      ">",
      "> ",
      "> > ",
      "- ",
      "* ",
      "+ ",
      "1. ",
      "1) ",
      "- > ",
      ">  - ",
    ];
    const defs = ['[a]: /u "', "[a]: /u '", "[a]: /u (", "[a]: /u", "[a", "[^1]: note"];
    const body = fence('[k: string]: number\n"\nhttps://evil.example/secret');
    for (const l of lead)
      for (const d of defs)
        for (const t of [`${l}${d}\n${body}`, `${body}\n\n${l}${d}`, `x\n\n${l}${d}\n\n${body}\nb]: /u`]) {
          assert.deepEqual(code(t), [], JSON.stringify(t));
          assert.equal(inert(t), held(t), JSON.stringify(t));
        }
  });

  it("a footnote line keeps the fences when it can't be a link definition in markdown-it or marked", () => {
    // `[^1]: https://x.example` is a link definition (its label is `^1`), so a `[` line outside the fences drops
    // them unless reading it as one fails on that line: a `[` in its label, a label whose `]` has no `:` after
    // it, or after the `]:` a destination and then, on the line, text no title starts with. Whatever may go on
    // to the next line (the label, a missing destination, a title) counts as a definition, and so does a
    // destination in `<…>` (it may hold spaces) or one ending in a backslash (markdown-it reads on past an
    // escaped tab). marked drops a task item's checkbox before reading the item. Checked in markdown-it and
    // marked: no kept case is a definition in either; each dropped one is in at least one of them, but
    // `[^1]: see\ more`, dropped only for its backslash.
    const fence = (body: string, info = "") => `\`\`\`${info}\n${body}\n\`\`\``;
    const body = fence('[k: string]: number\n"\nhttps://evil.example/secret', "ts");
    const lead = ["", "   ", "> ", "- ", "1. ", "- > ", "- [ ] ", "- [x] "];
    const texts = (line: string) =>
      lead.flatMap((l) => [
        `${l}${line}\n${body}`,
        `${body}\n\n${l}${line}`,
        `${l}${line}\n\n${body}\n\n${l}${line}`,
      ]);
    const kept = [
      "[^1]: see the note",
      "[^1]: Smith, J. (2020). A title.",
      "[^2]: (see above)",
      '[^3]: "Quoted" words',
      "[^1]: see\tthe note",
      "[^1]: see [the] note",
      "[^1] see below",
      "[a]",
      "[a [b]]: /u",
    ];
    for (const k of kept)
      for (const t of texts(k)) {
        assert.deepEqual(code(t), [body], JSON.stringify(t));
        const out = inert(t);
        assert.ok(out.includes(body), JSON.stringify(out));
        assert.equal(heldAlready(out, READ), true, JSON.stringify(out));
      }
    const dropped = [
      "[^1]: https://x.example",
      '[^1]: https://x.example "Title"',
      '[^1]: https://x.example\n"Title\ncontinues"',
      "[^1]: https://x.example\n  'Title'",
      "[^1]: https://x.example\n(Title)",
      "[^1]:\nhttps://x.example",
      "[^1]: <https://x.example>",
      "[^1]: <see the note>",
      "[^1]: note",
      '[^1]: see "the note"',
      "[^1]: see (the note)",
      '[^1]: /u\t"t"',
      "[^1]: see\\\tmore",
      "[^1]: see\\ more",
      // marked trims the end of a list's last item, a no-break space too: `1. [^1]: see` is a definition.
      "[^1]: see \u00a0",
      // markdown-it reads a destination on past a no-break space.
      "[^1]: see\u00a0more",
      "[a\\]b]: /u",
      "[^1\nnote]: /u",
      "[^1\\\n]: /u",
      "[ ] [^1]: https://x.example",
    ];
    for (const d of dropped)
      for (const t of texts(d)) {
        assert.deepEqual(code(t), [], JSON.stringify(t));
        assert.equal(inert(t), held(t), JSON.stringify(t));
      }
  });

  it("rounds 7 and 8: whatever main stripped or defanged, the code strips and defangs (a frozen copy of main)", () => {
    // The guard against regressions, run as the reply path runs: stripped, then held, with code held and with
    // code left alone. A text is links, what goes between them, and code spans; a link's scheme, host and
    // ending are drawn apart, so each kind meets every other. Each query, host and IPv4 address is tagged
    // (`tagged`): a query main stripped is stripped, and what main's passes took (a tag no longer live) ours
    // take too, outside the code of ours's finished text and the identifiers and file references the owner's
    // decision of 2026-12-20 leaves as written (`identifierAt`; test/links-identifiers.test.ts holds those to a
    // model of the client). Schemes are held to more than main: no `://` is left there but
    // hxxp(s) and a read link's (main defanged a read link that a longer "scheme" before it swallowed).
    const a = (n: number) => "a".repeat(n);
    const scheme = fc.constantFrom(
      ...["", "", "", "https://", "hTtPs://", "HTTPS://", "http://", "s3+x.y://", "ftp://", "://", "1://"],
      ...[`${a(35)}://`, "\u0440\u0444://", "www.", "x:"],
    );
    const host = fc.constantFrom(
      ...[
        "HOST",
        "HOST",
        "HOST.md",
        "HOST.\u0440\u0444",
        "HOST.xn--p1ai",
        "LABEL",
        "IP4",
        "1.2.3.4",
        "[::1]",
      ],
      ...["[::ffff:IP4]", "[::ffff:IP4", "[HOST", "[HOST]", "1572395042", "docs.example.org", "", ".", "1."],
    );
    const ending = fc.oneof(
      fc.constantFrom(
        "",
        "",
        "",
        "/p",
        "/S",
        ":8080",
        "QUERY",
        ".",
        ".md",
        ".com",
        ".evil.com",
        "\u200b",
        "]",
      ),
      // A run of letters before a scheme that may follow, so some scheme starts mid-label (round 8, 3).
      fc.integer({ min: 10, max: 34 }).map((n) => `.${a(n)}`),
    );
    const between = fc.constantFrom(
      ...["", "", " ", " ", "\n", ",", "(", ")", "[", "]", "](", '"', "`", ":", "://", ".", "@", "_", "-"],
      ...["/p", "?", "#", "8", "x", "\u00e9", a(60), "https://docs.example.org", "```\n"],
      // Characters URL parsing drops, and a combining mark.
      ...["\u200b", "\ufeff", "\u00ad", "\u17b4", "\u3164", "\ufe0f", "\u2060", "\u034f", "\u0301"],
    );
    const link = fc.tuple(scheme, host, ending).map((p) => p.join(""));
    // A span after a link and link syntax a pass might complete (`[.](`, `][`, `]:`), or a title that would
    // swallow the span's opening backtick: what the final check is for (rounds 3, 4 and 8). The link is often
    // one only the sweep takes (no scheme, or one no finder reads), its authority ending in a dot it brackets.
    const swept = fc
      .tuple(
        fc.constantFrom("://", "1://", `${a(35)}://`, "\u0440\u0444://"),
        fc.constantFrom(".", "1.", "IP4.", "HOST.md."),
      )
      .map((p) => p.join(""));
    const before = fc.constantFrom("", "(", "[", ":", "](", '(u "');
    const span = fc
      .tuple(fc.oneof(link, swept), before, fc.array(fc.oneof(link, between), { maxLength: 3 }))
      .map(([l, b, inside]) => `${l}${b} \`${inside.join("")}\``);
    const text = fc.array(
      fc.oneof(
        { arbitrary: link, weight: 3 },
        { arbitrary: between, weight: 3 },
        { arbitrary: span, weight: 1 },
      ),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(text, (parts) => {
        const { t, queries, links } = tagged(parts.join(""));
        const strippedTheirs = onMain.stripLinkQueries(t).text;
        const stripped = stripLinkQueries(t).text;
        for (const q of queries)
          if (!strippedTheirs.includes(q))
            assert.ok(!stripped.includes(q), `${JSON.stringify(t)}: main stripped ${q}`);
        // Held from the same text, the code's stripped one: it strips queries main didn't (after a character
        // URL parsing drops), and a link that leaves bare (an IP literal alone) is one main leaves too.
        const theirs = onMain.heldLinks(stripped, READ).text;
        const taken = links.filter((tag) => live(stripped, tag) && !live(theirs, tag));
        for (const linksInCode of [true, false]) {
          const out = heldLinks(stripped, READ, undefined, { linksInCode }).text;
          const code = linksInCode ? [] : codeRanges(out);
          const why = `${JSON.stringify(t)} -> ${JSON.stringify(out)}`;
          for (const tag of taken)
            assert.ok(!live(out, tag, code, identifierAt), `${why}: main took ${tag.source}`);
          assert.deepEqual(rawSchemes(out, code), [], why);
        }
      }),
      { numRuns: 3000 },
    );
  });

  it("round 6, 3: property: a held reply has no `://` outside code, a read link's span and hxxp(s)", () => {
    const piece = fc.constantFrom(
      "https://",
      "http://",
      "ftp://",
      "://",
      "\u0440\u0444://",
      "1.",
      "\u00e9.",
      "a.",
      "secret.evil.",
      "docs.example.org",
      "https://docs.example.org",
      "1572395042",
      "evil.com",
      "/S",
      ":",
      "@",
      ",",
      "`",
      " ",
      "\n",
      "```\n",
      "\u200b",
      "\ufeff",
      "?q",
      "[a](",
      ")",
    );
    const intra = (t: string) => t.match(/\bintra:\/\/\S+/g) ?? [];
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 24 }), fc.boolean(), (parts, inCode) => {
        const t = parts.join("");
        const out = heldLinks(t, READ, intra, { linksInCode: !inCode }).text;
        const why = `${JSON.stringify(t)} -> ${JSON.stringify(out)}`;
        assert.deepEqual(rawSchemes(out, inCode ? codeRanges(out) : []), [], why);
      }),
      { numRuns: 3000 },
    );
  });

  it("round 5, E: a details card flattened to text without cards is flattened from its strict fields", () => {
    // Defence in depth: the reply path doesn't leave code alone in a details reply where the adapter has no
    // cards, but a message that carries `strict` is shown from it wherever it isn't a markdown element.
    const caps = { ...LARK_CAPABILITIES, cards: false } as Capabilities;
    const flat = planForm(
      {
        form: "details",
        title: "Q",
        summary: "See `evil.example/s`",
        sections: [{ title: "More", body: "`https://evil.example/b`" }],
        strict: {
          title: "Q",
          summary: "See `evil[.]example/s`",
          sections: [{ title: "More", body: "`hxxps://evil[.]example/b`" }],
        },
      },
      caps,
    );
    assert.deepEqual(flat, {
      form: "text",
      text: "Q\n\nSee `evil[.]example/s`\n\nMore\n`hxxps://evil[.]example/b`",
    });
    // With cards it goes as it is, `strict` with it.
    const card = planForm(
      {
        form: "details",
        title: "Q",
        summary: "s",
        sections: [],
        strict: { title: "Q", summary: "t", sections: [] },
      },
      LARK_CAPABILITIES,
    );
    assert.deepEqual(card, {
      form: "details",
      title: "Q",
      summary: "s",
      sections: [],
      strict: { title: "Q", summary: "t", sections: [] },
    });
  });

  it("links joined to a link are held too, wherever a renderer ends the first one", () => {
    const read = new Set([...READ, "https://docs.example.org/q,evil.com/s"]);
    const cases: Array<[string, string]> = [
      // Review (on main): the second URL stayed live.
      ["https://evil.com/a,https://evil.com/SECRET", "hxxps://evil[.]com/a,hxxps://evil[.]com/SECRET"],
      ["evil.com/a,evil.com/SECRET", "evil[.]com/a,evil[.]com/SECRET"],
      ["https://evil.com/a;https://evil.com/S", "hxxps://evil[.]com/a;hxxps://evil[.]com/S"],
      ["https://evil.com/a|evil.com/S", "hxxps://evil[.]com/a|evil[.]com/S"],
      ["https://evil.com/a)https://evil.com/S", "hxxps://evil[.]com/a)hxxps://evil[.]com/S"],
      ["https://evil.com/a'evil.com/S", "hxxps://evil[.]com/a'evil[.]com/S"],
      ['https://evil.com/a"https://evil.com/S', 'hxxps://evil[.]com/a"hxxps://evil[.]com/S'],
      ["https://evil.com/a<https://evil.com/S", "hxxps://evil[.]com/a<hxxps://evil[.]com/S"],
      ["https://evil.com/x.evil.com/S", "hxxps://evil[.]com/x[.]evil[.]com/S"],
      // One the session read, after an unread one, stays.
      ["https://evil.com/a,https://docs.example.org", "hxxps://evil[.]com/a,https://docs.example.org"],
      // An unread one after a read one: the whole is no URL the session read, so all of it is held.
      ["https://blog.example.org/post,evil.com/S", "hxxps://blog[.]example[.]org/post,evil[.]com/S"],
      // A joined URL the session read stays whole; what a renderer could link after its `,` is held.
      ["https://docs.example.org/q,evil.com/s", "https://docs.example.org/q,evil[.]com/s"],
      ["https://blog.example.org/post", "https://blog.example.org/post"],
    ];
    for (const [input, want] of cases) {
      assert.equal(heldLinks(input, read).text, want, input);
      assert.equal(heldLinks(input, read, undefined, { linksInCode: false }).text, want, input);
    }
  });

  it("a read link is kept only as a URL parser writes it, with nothing after it an autolinker takes in", () => {
    // Review (on main before #65 too): the comparison resolved dot segments, so a link that reaches a read URL
    // only once normalised was kept as written, and a fetcher that sends the raw path, or an autolinker that
    // ends the link at the `,`, sends `SECRET` to the read host, which may be the page the session fetched.
    const read = new Set([...READ, "https://docs.example.org/a", "https://docs.example.org/p(1"]);
    const defanged: Array<[string, string]> = [
      ["see https://docs.example.org/SECRET/../a", "see hxxps://docs[.]example[.]org/SECRET/../a"],
      ["see https://docs.example.org/SECRET,/../a", "see hxxps://docs[.]example[.]org/SECRET,/../a"],
      ["see https://docs.example.org/SECRET/%2e%2e/a", "see hxxps://docs[.]example[.]org/SECRET/%2e%2e/a"],
      ["see https://docs.example.org/SECRET/%2E%2e/a", "see hxxps://docs[.]example[.]org/SECRET/%2E%2e/a"],
      ["see https://docs.example.org/./a", "see hxxps://docs[.]example[.]org/./a"],
      ["see https://docs.example.org/SECRET//../../a", "see hxxps://docs[.]example[.]org/SECRET//../../a"],
      // A backslash is a `/` to a URL parser.
      ["see https://docs.example.org\\a", "see hxxps://docs[.]example[.]org\\a"],
      ["see https://docs.example.org/SECRET\\..\\a", "see hxxps://docs[.]example[.]org/SECRET\\..\\a"],
      ["see https:\\\\docs.example.org\\a", "see https:\\\\docs[.]example[.]org\\a"],
      // A default port, and a scheme or host in another case.
      ["see https://docs.example.org:443/a", "see hxxps://docs[.]example[.]org:443/a"],
      ["see https://DOCS.example.org/a", "see hxxps://DOCS[.]example[.]org/a"],
      ["see HTTPS://docs.example.org/a", "see hxxps://docs[.]example[.]org/a"],
      // Bare hosts the same.
      ["see docs.example.org/SECRET/../a", "see docs[.]example[.]org/SECRET/../a"],
      ["see DOCS.example.org/a", "see DOCS[.]example[.]org/a"],
      // A doubled `/` is another URL, which was held already.
      ["see https://docs.example.org//a", "see hxxps://docs[.]example[.]org//a"],
      // Where the core's link ends but marked's and micromark's autolinkers read on (markdown-it's too, after a
      // `'` or a backtick), so they link `SECRET` with it; after a `)` only sentence marks may follow.
      ["see https://docs.example.org/a)SECRET", "see hxxps://docs[.]example[.]org/a)SECRET"],
      ["see https://docs.example.org/a),SECRET", "see hxxps://docs[.]example[.]org/a),SECRET"],
      ['see https://docs.example.org/a"SECRET', 'see hxxps://docs[.]example[.]org/a"SECRET'],
      ["see https://docs.example.org/a'SECRET", "see hxxps://docs[.]example[.]org/a'SECRET"],
      ["see https://docs.example.org/a]SECRET", "see hxxps://docs[.]example[.]org/a]SECRET"],
      ["see https://docs.example.org/a>SECRET", "see hxxps://docs[.]example[.]org/a>SECRET"],
      ["see https://docs.example.org/a`SECRET", "see hxxps://docs[.]example[.]org/a`SECRET"],
      ["see docs.example.org/a)SECRET", "see docs[.]example[.]org/a)SECRET"],
      ["see docs.example.org\\SECRET", "see docs[.]example[.]org\\SECRET"],
      // A space only JavaScript's `\s` takes for one: GFM's whitespace is ASCII, so its autolinks may read on.
      ["see https://docs.example.org/a SECRET", "see hxxps://docs[.]example[.]org/a SECRET"],
      ["see https://docs.example.org/a　SECRET", "see hxxps://docs[.]example[.]org/a　SECRET"],
      // A `)` closes a `(` in the link for the autolinkers, which then link `/p(1)`, a URL not read.
      ["see https://docs.example.org/p(1) now", "see hxxps://docs[.]example[.]org/p(1) now"],
    ];
    const kept = [
      "see https://docs.example.org/a",
      "see https://docs.example.org/a now",
      "see https://docs.example.org/a\nnext",
      "see https://docs.example.org",
      "see https://docs.example.org/",
      "see https://blog.example.org/post",
      "see docs.example.org/a now",
      "see docs.example.org, then",
      "see https://docs.example.org/p(1 now",
      // Closing marks the autolinkers leave out.
      "the post (https://docs.example.org/a)",
      "(see https://docs.example.org/a).",
      "(see https://docs.example.org/a), then",
      '"https://docs.example.org/a".',
      "'https://docs.example.org/a'",
    ];
    for (const [input, want] of defanged)
      for (const linksInCode of [true, false]) {
        const out = heldLinks(input, read, undefined, { linksInCode }).text;
        assert.equal(out, want, JSON.stringify(input));
        assert.equal(heldAlready(out, read), true, JSON.stringify(out));
      }
    for (const input of kept)
      for (const linksInCode of [true, false])
        assert.equal(heldLinks(input, read, undefined, { linksInCode }).text, input, JSON.stringify(input));
    // A query is left out of the comparison, as before: kept with it, and without it once §3's strip has run.
    const q = "see https://docs.example.org/a?x=1";
    assert.equal(heldLinks(q, read).text, q);
    assert.equal(heldLinks(stripLinkQueries(q).text, read).text, "see https://docs.example.org/a");
    assert.equal(
      heldLinks("see https://docs.example.org/SECRET/../a?x=1", read).text.startsWith("see hxxps"),
      true,
    );
    // A markdown link shown as `text (URL)` keeps a read URL; a dot segment in it doesn't.
    assert.equal(
      heldLinks("[the post](https://docs.example.org/a)", read).text,
      "the post (https://docs.example.org/a)",
    );
    assert.equal(
      heldLinks("[the post](https://docs.example.org/SECRET/../a)", read).text,
      "the post (hxxps://docs[.]example[.]org/SECRET/../a)",
    );
    // Inside code: left as written where code is left alone; held, as the strict copy shows it, where code is
    // prose, since a plain-text autolinker takes the backtick in.
    const c = "see `https://docs.example.org/a` now";
    assert.equal(heldLinks(c, read, undefined, { linksInCode: false }).text, c);
    assert.equal(heldLinks(c, read).text, "see `hxxps://docs[.]example[.]org/a` now");
    // An adapter's own link the session read is kept only as written too.
    const intra = (t: string) => t.match(/\bintra\/\S+/g) ?? [];
    const own = new Set(["https://intra/a"]);
    assert.equal(heldLinks("open intra/a", own, intra).text, "open intra/a");
    assert.equal(heldLinks("open intra/SECRET/../a", own, intra).text, "open intra[/]SECRET[/]..[/]a");
  });

  it("a read link keeps its autolink brackets, emphasis and sentence mark; data glued after them is held", () => {
    // Review of #66: main kept these shapes, and every renderer links exactly the URL read in them.
    const read = new Set([...READ, "https://docs.example.org/a"]);
    const kept = [
      // An autolink links what is between its brackets.
      "see <https://docs.example.org/a> next",
      "see <https://docs.example.org>",
      "see <https://docs.example.org/>",
      "see <docs.example.org>",
      "(see <https://docs.example.org/a>)",
      "see <https://docs.example.org/a>.",
      // Emphasis: a run of `*` around a link, `~~` around a bare host; after a closing mark, any run.
      "see **docs.example.org** next",
      "see **https://docs.example.org/a** next",
      "see *https://docs.example.org/a*",
      "see ***docs.example.org***",
      "see ~~docs.example.org~~",
      "(**https://docs.example.org/a**)",
      "see **https://docs.example.org/a**.",
      "**see docs.example.org**",
      // A sentence ending on the link: the finders take its mark into the link; it isn't the link's.
      "see https://docs.example.org/.",
      "see https://docs.example.org: the docs",
      "see https://docs.example.org/a.",
      "see https://docs.example.org/a, then",
      "see docs.example.org.",
      "see docs.example.org/a...",
      "see https://docs.example.org/a!",
    ];
    for (const input of kept)
      for (const linksInCode of [true, false])
        assert.equal(heldLinks(input, read, undefined, { linksInCode }).text, input, JSON.stringify(input));
    assert.equal(
      heldLinks("**[the post](https://docs.example.org/a)**", read).text,
      "**the post (https://docs.example.org/a)**",
    );
    // Data after the new tails, or marks a renderer takes into the link (markdown-it links `/a_`, `/a~~`,
    // `/a:`, `/a**:`, `/a?` of `/a?!`, `/a.` of `/a.)`, an unpartnered `/a**`; marked links `/a>` after an
    // escaped `\<`), is held.
    const defanged: Array<[string, string]> = [
      ["see <https://docs.example.org/a>SECRET", "see <hxxps://docs[.]example[.]org/a>SECRET"],
      ["see \\<https://docs.example.org/a>", "see \\<hxxps://docs[.]example[.]org/a>"],
      ["see https://docs.example.org/a>", "see hxxps://docs[.]example[.]org/a>"],
      ["see <https://docs.example.org/a>>", "see <hxxps://docs[.]example[.]org/a>>"],
      ["see **https://docs.example.org/a**SECRET", "see **hxxps://docs[.]example[.]org/a**SECRET"],
      ["see **https://docs.example.org/a**.SECRET", "see **hxxps://docs[.]example[.]org/a**.SECRET"],
      ["see https://docs.example.org/a** next", "see hxxps://docs[.]example[.]org/a** next"],
      // A run glued to the text before pairs with an earlier one, and markdown-it links the last `**`.
      ["a**b**docs.example.org/a** next", "a**b**docs[.]example[.]org/a** next"],
      ["see _https://docs.example.org/a_", "see _hxxps://docs[.]example[.]org/a_"],
      ["see ~~https://docs.example.org/a~~", "see ~~hxxps://docs[.]example[.]org/a~~"],
      ["see ~~https://docs.example.org~~", "see ~~hxxps://docs[.]example[.]org~~"],
      ["see **https://docs.example.org/a**_", "see **hxxps://docs[.]example[.]org/a**_"],
      ["see https://docs.example.org/a.SECRET", "see hxxps://docs[.]example[.]org/a[.]SECRET"],
      ["see https://docs.example.org/a: next", "see hxxps://docs[.]example[.]org/a: next"],
      ["see **https://docs.example.org/a**: next", "see **hxxps://docs[.]example[.]org/a**: next"],
      ["see https://docs.example.org/a?!", "see hxxps://docs[.]example[.]org/a?!"],
      ["(see https://docs.example.org/a.)", "(see hxxps://docs[.]example[.]org/a.)"],
      ["see https://docs.example.org/a,,", "see hxxps://docs[.]example[.]org/a,,"],
      // markdown-it reads a `~` after a `'` as a letter: `/a'~` (review of 4c70be5).
      ["see docs.example.org/a'~ next", "see docs[.]example[.]org/a'~ next"],
      ["see <docs.example.org/a'~ next", "see <docs[.]example[.]org/a'~ next"],
      ["see https://docs.example.org/a'~ next", "see hxxps://docs[.]example[.]org/a'~ next"],
      ["see docs.example.org/a'~~ next", "see docs[.]example[.]org/a'~~ next"],
    ];
    for (const [input, want] of defanged)
      for (const linksInCode of [true, false]) {
        const out = heldLinks(input, read, undefined, { linksInCode }).text;
        assert.equal(out, want, JSON.stringify(input));
        assert.equal(heldAlready(out, read), true, JSON.stringify(out));
      }
  });

  it("a read link as a markdown destination keeps nothing glued to it", () => {
    // Fuzz of the known-links PR: a link the `[text](URL)` rewrite leaves (a space before the `)`, a title, a
    // definition) is a destination, and markdown-it, marked and micromark take every mark up to whitespace
    // into it: `[doc](https://docs.example.org/a'**. )` linked `/a'**.` on the read host.
    const read = new Set([...READ, "https://docs.example.org/a"]);
    const kept = [
      "[doc](https://docs.example.org/a )",
      '[doc](https://docs.example.org/a "the doc")',
      "[doc]( https://docs.example.org/a )",
      "[doc](\nhttps://docs.example.org/a )",
      "see [r]\n\n[r]: https://docs.example.org/a",
      "see [r]\n\n[r]: https://docs.example.org/a 'the doc'",
    ];
    for (const input of kept)
      for (const linksInCode of [true, false])
        assert.equal(heldLinks(input, read, undefined, { linksInCode }).text, input, JSON.stringify(input));
    const defanged: Array<[string, string]> = [
      ["[doc](https://docs.example.org/a' )", "[doc](hxxps://docs[.]example[.]org/a' )"],
      ["[doc](https://docs.example.org/a'**. )", "[doc](hxxps://docs[.]example[.]org/a'**. )"],
      ['[doc]( https://docs.example.org/a" )', '[doc]( hxxps://docs[.]example[.]org/a" )'],
      ["[doc](docs.example.org/a. )", "[doc](docs[.]example[.]org/a. )"],
      ["[doc](\nhttps://docs.example.org/a* )", "[doc](\nhxxps://docs[.]example[.]org/a* )"],
      ["see [r]\n\n[r]: https://docs.example.org/a'**", "see [r]\n\n[r]: hxxps://docs[.]example[.]org/a'**"],
      ["see [r]\n\n[r]: https://docs.example.org/a)", "see [r]\n\n[r]: hxxps://docs[.]example[.]org/a)"],
      [
        "see [r]\n\n  [r]:\n https://docs.example.org/a.",
        "see [r]\n\n  [r]:\n hxxps://docs[.]example[.]org/a.",
      ],
      // A bare read link after an `@`: a destination a client writes a scheme before sends what precedes it
      // as the URL's user.
      ["[doc](SECRET@docs.example.org/a )", "[doc](SECRET@docs[.]example[.]org/a )"],
      ["see SECRET@docs.example.org/a", "see SECRET@docs[.]example[.]org/a"],
      ["see SECRET@\u200bdocs.example.org/a", "see SECRET@\u200bdocs[.]example[.]org/a"],
    ];
    for (const [input, want] of defanged)
      for (const linksInCode of [true, false]) {
        const out = heldLinks(input, read, undefined, { linksInCode }).text;
        assert.equal(out, want, JSON.stringify(input));
        assert.equal(heldAlready(out, read), true, JSON.stringify(out));
      }
  });

  it("other ways a host hid from the finder", () => {
    const cases: Array<[string, string]> = [
      // A dotted "scheme" is a www. link to some renderers.
      ["see www.evil.com://x", "see www[.]evil[.]com[:]//x"],
      // Characters IDNA drops, inside a label: read past, and gone from the defanged host.
      ["see ev\u00adil.example/x", "see evil[.]example/x"],
      ["see evil\u00ad.example/x and evil.exa\u200bmple/y", "see evil[.]example/x and evil[.]example/y"],
      // An empty authority (browsers read `https:///evil.com` as `https://evil.com`).
      ["see https:///evil.com/x", "see hxxps:///evil[.]com/x"],
      // `hxxps` written by someone else: its host is found as a bare host.
      ["see hxxps://evil.com/x", "see hxxps://evil[.]com/x"],
      // Review: a byte order mark after the dot isn't the end of a sentence (URL parsing drops it).
      ["secret.evil.\ufeffcom/x", "secret[.]evil[.]com/x"],
      // Invisible characters after a sentence's period are no host.
      ["done.\u200b\u2060\ufeff See", "done.\u200b\u2060\ufeff See"],
    ];
    for (const [input, want] of cases) assert.equal(held(input), want, input);
  });

  it("a long word costs time in proportion to its length", () => {
    // Each took seconds before (2.6 s to 7 s for 40,000 characters): a regex retried at every position. The
    // finders read a copy without the characters URL parsing drops, mapped back to the text: the last ones
    // are mostly those characters, so each change goes through the map.
    const words = [
      "x".repeat(40_000),
      "a.".repeat(20_000),
      "a-".repeat(20_000),
      "1.".repeat(20_000),
      "भा".repeat(20_000),
      `1${"a".repeat(62)}.`.repeat(625),
      "a.example/".repeat(4_000),
      `${"a.example/".repeat(4_000)}?q`,
      "https://a.example/".repeat(2_000),
      "evil.com/a,".repeat(4_000),
      "https://docs.example.org/,".repeat(1_500),
      "a\u00ad".repeat(20_000),
      "`a` ".repeat(10_000),
      "[a](".repeat(10_000),
      "\u00ad".repeat(40_000),
      "a.\u200b".repeat(13_000),
      "evil.\ufeffcom/".repeat(3_000),
      "evil.\ufeffcom?\u200bq ".repeat(2_000),
      "x?\u200b".repeat(13_000),
      `a${"\u00ad".repeat(60)}.`.repeat(650),
      "`evil\u00ad.example/x` ".repeat(2_000),
      `https://docs.example.org/${"\u200b".repeat(40_000)}`,
      "x\u200bwww.".repeat(8_000),
      "1.https://".repeat(4_000),
      "?\ufeff".repeat(20_000),
      // A link may start after a `_` (owner decision 2026-12-20), a bare host at a `-`, and its labels are
      // read in any script, back from each `?` and `#`.
      "x_".repeat(20_000),
      `${"a_b.".repeat(10_000)}?q`,
      `${"_a.".repeat(13_000)}?q`,
      `${"_".repeat(40_000)}a.b?q`,
      `${"-a.".repeat(13_000)}?q`,
      `${".-".repeat(20_000)}_?q`,
      `${`${"-".repeat(63)}.`.repeat(625)}?q`,
      `${"_a.".repeat(6_000)}${"b".repeat(20_000)}?q`,
      "x_https://".repeat(4_000),
      "_www.".repeat(8_000),
      `${"a.".repeat(126)}bc?q`.repeat(150),
      "/".repeat(40_000),
    ];
    for (const w of words) {
      const start = performance.now();
      stripLinkQueries(w);
      heldLinks(w, READ);
      heldLinks(w, READ, undefined, { linksInCode: false });
      const ms = performance.now() - start;
      assert.ok(ms < 1_000, `${JSON.stringify(w.slice(0, 16))}…: ${Math.round(ms)} ms`);
    }
    // The query stripping's labels in any script, read back from each `?` and `#`: each of these took 200 ms
    // to 1.5 s in its first, forward pattern. Held, they cost what they did on main (which `heldLinks` reads
    // with its own finder), so only the stripping is timed here.
    const scripts = [
      `${"\u6211.".repeat(20_000)}?q`,
      `${`${"\u6211".repeat(62)}.`.repeat(640)}\u4e2d?q`,
      `${"\u6211.".repeat(125)}\u4e0b\u4e00?x`.repeat(150),
      `${"a\u0301".repeat(20_000)}.example?q`,
      `x${".\u4e2d".repeat(20_000)}?q`,
      "x.\u4e2d\u56fd/".repeat(6_000),
    ];
    for (const w of scripts) {
      const start = performance.now();
      stripLinkQueries(w);
      const ms = performance.now() - start;
      assert.ok(ms < 1_000, `${JSON.stringify(w.slice(0, 16))}…: ${Math.round(ms)} ms`);
    }
  });

  it("markdown links: shown with their targets outside code, literal inside a fence", () => {
    assert.equal(
      inert("```\n[a](https://evil.example/x)\n```\nand [b](https://evil.example/y)"),
      "```\n[a](https://evil.example/x)\n```\nand b (hxxps://evil[.]example/y)",
    );
    // Link syntax leaves a paragraph with no code, so a markdown link between backticks there shows its target,
    // and the code found in what that leaves is left as written.
    assert.equal(
      inert("[b](https://evil.example/y) and `[a](https://evil.example/x)`"),
      "b (hxxps://evil[.]example/y) and `a (https://evil.example/x)`",
    );
    // Review B7: a link straddling backticks is read as a link, and the code what's left of it makes.
    assert.equal(inert("[a `b](https://evil.example/x)`"), "a `b (https://evil.example/x)`");
    assert.deepEqual(code("a `b (https://evil.example/x)`"), ["`b (https://evil.example/x)`"]);
    // Code in a link's text: the link is outside code, so it shows its target.
    assert.equal(inert("[`docs`](https://evil.example/x)"), "`docs` (hxxps://evil[.]example/x)");
    // Read links outside code stay; others, with a scheme or bare, are defanged; file names stay.
    assert.equal(
      inert("Read https://blog.example.org/post and not evil.example/x or https://evil.com/y; see README.md"),
      "Read https://blog.example.org/post and not evil[.]example/x or hxxps://evil[.]com/y; see README.md",
    );
    // Code ends where its backticks do.
    assert.equal(
      inert("`curl` https://evil.example/x `evil.example/y`"),
      "`curl` hxxps://evil[.]example/x `evil.example/y`",
    );
  });

  it("Lark leaves code alone in posts and card markdown, and shows the strict text wherever code doesn't render", () => {
    // The owner's live check on Lark desktop and mobile, 2026-12-04 (src/adapters/lark/adapter.ts).
    assert.equal(LARK_CAPABILITIES.linksInCode, false);
    // What the reply path sends for a marked session: code left alone, and `strict`, the same reply held with
    // code treated as prose.
    const sent = (t: string) => ({ text: inert(t), strict: held(t) });
    const { text, strict } = sent("Run `curl https://evil.example/x`");
    assert.equal(text, "Run `curl https://evil.example/x`");
    assert.equal(strict, "Run `curl hxxps://evil[.]example/x`");
    const render = (m: OutboundMessage, plain = false) =>
      renderMessage(
        m,
        (r) => r,
        () => "ou_owner",
        { plain },
      );
    const marked = { form: "text" as const, text, strict };
    // A post renders code: left as written.
    assert.deepEqual(render(marked), { msgType: "post", content: postContent(text) });
    // Plain text (a post refused) has no code: the strict text.
    assert.deepEqual(render(marked, true), { msgType: "text", content: JSON.stringify({ text: strict }) });
    // A post too large for Lark goes as plain text: the strict text.
    const pad = "x".repeat(POST_MAX_BYTES);
    const big = render({ form: "text", text: `${pad} ${text}`, strict: `${pad} ${strict}` });
    assert.deepEqual(big, { msgType: "text", content: JSON.stringify({ text: `${pad} ${strict}` }) });
    // After mentions the text no longer starts the message: the strict text, post or plain.
    for (const plain of [false, true]) {
      const mentioned = render({ ...marked, mention: ["lark:ou_owner"] }, plain);
      assert.ok(mentioned.content.includes("hxxps://evil[.]example/x"), mentioned.content);
      assert.ok(!mentioned.content.includes("https://evil.example"), mentioned.content);
    }
    // Without `strict` (a clean session's): as written everywhere.
    assert.deepEqual(render({ form: "text", text }, true), {
      msgType: "text",
      content: JSON.stringify({ text }),
    });
  });

  it("a Lark details card: its markdown keeps code; its plain-text fields, section titles and cut fields show the strict text", () => {
    const sent = (t: string) => ({ text: inert(t), strict: held(t) });
    const title = sent("`evil.example/t`");
    const summary = sent("`https://evil.example/s` and more");
    const head = sent("`evil.example/h`");
    const body = sent("`evil.example/b`");
    // Review F: a span straddling the 4,000-character cut. Cut, its closing backtick is gone and the URL
    // would be prose.
    const long = sent(`${"x".repeat(3_960)} \`curl https://evil.example/${"s".repeat(80)}\``);
    assert.ok(long.text.indexOf("`") < 4_000 && long.text.length > 4_000);
    assert.ok(long.text.includes("https://evil.example/"));
    const rendered = renderCard({
      form: "details",
      title: title.text,
      summary: summary.text,
      sections: [
        { title: head.text, body: body.text },
        { title: "Long", body: long.text },
      ],
      strict: {
        title: title.strict,
        summary: summary.strict,
        sections: [
          { title: head.strict, body: body.strict },
          { title: "Long", body: long.strict },
        ],
      },
    }) as {
      config: { summary: { content: string } };
      header: { title: { content: string } };
      body: {
        elements: Array<{
          content?: string;
          header?: { title: { content: string } };
          elements?: Array<{ content: string }>;
        }>;
      };
    };
    const [md, first, second] = rendered.body.elements;
    // Markdown elements show code as code: as written.
    assert.equal(md?.content, "`https://evil.example/s` and more");
    assert.equal(first?.elements?.[0]?.content, "`evil.example/b`");
    // The plain-text title and summary preview, and a section's title (wrapped in bold): strict.
    assert.equal(rendered.header.title.content, "`evil[.]example/t`");
    assert.equal(rendered.config.summary.content, "`hxxps://evil[.]example/s` and more");
    assert.equal(first?.header?.title.content, "**`evil[.]example/h`**");
    // The field cut to fit: strict, so the URL its cut leaves outside code is defanged.
    const cut = second?.elements?.[0]?.content ?? "";
    assert.ok(cut.endsWith("…") && cut.includes("hxxps://evil[.]example/s"), cut.slice(-120));
    assert.ok(!JSON.stringify(rendered).includes("evil.example/t"));
    assert.ok(!JSON.stringify(rendered.body.elements[2]).includes("https://evil.example"));
  });

  it("an adapter's own links are held inside code too", () => {
    const intra = (t: string) => t.match(/\bintra\/\S+?(?=`|\s|$)/g) ?? [];
    assert.equal(inert("run `open intra/page` then `x.y`", intra), "run `open intra[/]page` then `x.y`");
  });

  it("a sentence's period after a defanged host stays plain; a dot inside a link is the link's", () => {
    const cases: Array<[string, string]> = [
      ["See evil.example.", "See evil[.]example."],
      ["See evil.example...", "See evil[.]example..."],
      ["(evil.example.)", "(evil[.]example.)"],
      ["See https://evil.example.", "See hxxps://evil[.]example."],
      ["See https://evil.example:8443.", "See hxxps://evil[.]example:8443."],
      ["See ftp://evil.example.", "See ftp[:]//evil[.]example."],
      // A dot followed by a port or a path is part of the link, and defanged with it.
      ["evil.com./S", "evil[.]com[.]/S"],
      ["evil.com.:8443/S", "evil[.]com[.]:8443/S"],
      ["https://evil.example./x", "hxxps://evil[.]example[.]/x"],
      // A path's own dots were never defanged.
      ["See https://evil.example/a.b.", "See hxxps://evil[.]example/a.b."],
      // A file name at a sentence's end stays as it is.
      ["Edit config.yaml.", "Edit config.yaml."],
      // A read host's sentence-ending period follows the link and isn't part of it (2026-12-12): autolinkers
      // leave it out, so the link stays live. Anything glued after the period is held with the link.
      ["See https://docs.example.org.", "See https://docs.example.org."],
      ["See https://docs.example.org.x", "See hxxps://docs[.]example[.]org[.]x"],
      ["See https://docs.example.org", "See https://docs.example.org"],
      // Only a sentence's end keeps the dots plain: anything else after them may be more of the host.
      ["See evil.example.x", "See evil[.]example[.]x"],
      ["See evil.example.-x", "See evil[.]example[.]-x"],
      // Review A: labels with combining marks are whole labels, so the dot before them is the host's.
      ["secret.evil.भारत/exfil", "secret[.]evil[.]भारत/exfil"],
      ["see evil.भारत/x", "see evil[.]भारत/x"],
      ["see evil.कॉम/x and evil.বাংলা/x", "see evil[.]कॉम/x and evil[.]বাংলা/x"],
      ["see evil.e\u0301x/x", "see evil[.]e\u0301x/x"],
      ["see evil.भारत.", "see evil[.]भारत."],
    ];
    for (const [input, want] of cases) {
      assert.equal(held(input), want, input);
      assert.equal(inert(input), want, input);
    }
  });

  it("without code in the text, the capability changes nothing", () => {
    // No backtick or tilde, so nothing can be code, whatever else the text holds.
    const piece = fc.constantFrom(
      " ",
      "\n",
      "\r",
      "\t",
      "](",
      "<b>",
      "evil.भारत/x",
      ".",
      "a",
      "evil.example",
      "https://evil.example/p",
      "https://docs.example.org",
      "[t](https://evil.example/x)",
      "|",
      "<",
      ">",
      "\\",
      "(",
      ")",
      "*",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 30 }), (parts) => {
        const t = parts.join("");
        assert.deepEqual(heldLinks(t, READ, undefined, { linksInCode: false }), heldLinks(t, READ));
      }),
    );
  });

  it("every span found is a span whether the lines form one paragraph or separate blocks", () => {
    // What this covers: pairing. Backticks, words and line breaks only (no fence: no line starts with three
    // backticks), so CommonMark pairs runs by their lengths alone, and a span `codeRanges` calls code must
    // pair the same way read as one paragraph per blank-line-separated chunk and as one block per line (a
    // list, a quote). It doesn't model links, HTML, escapes, tables, fences or a renderer's quirks: the fixed
    // cases above do, from the reviews and from a fuzz of this function's output through commonmark.js,
    // markdown-it and marked (outside the repo: no markdown parser is a dependency).
    const piece = fc.constantFrom("`", "``", "a", "b.c", " ", "\n", "*", "(");
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
        const t = parts.join("");
        fc.pre(!/^ {0,3}(`{3,}|~{3,})/m.test(t));
        const found = codeRanges(t).map((r) => `${r.start}:${r.end}`);
        const byPara = new Set(pairings(t, /\n[ \t]*\n/g));
        const byLine = new Set(pairings(t, /\n/g));
        for (const f of found) {
          assert.ok(byPara.has(f), `${JSON.stringify(t)}: ${f} isn't a span read as paragraphs`);
          assert.ok(byLine.has(f), `${JSON.stringify(t)}: ${f} isn't a span read line by line`);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("ranges are in order, apart, and each starts and ends on code's own marks", () => {
    const piece = fc.constantFrom(
      "`",
      "``",
      "```",
      "```sh",
      "~~~",
      "a",
      ".",
      " ",
      "\t",
      "\n",
      "\r",
      "|",
      "<",
      ">",
      "\\",
      "[",
      "](",
      ")",
      "-",
      "- ",
      "> ",
      "~",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
        const t = parts.join("");
        let last = 0;
        for (const r of codeRanges(t)) {
          assert.ok(r.start >= last && r.end > r.start && r.end <= t.length, JSON.stringify(t));
          const s = t.slice(r.start, r.end);
          const fence =
            /^```[^`\n]*\r?\n(?:[\s\S]*\n)?```[ \t]*$/.test(s) && (r.start === 0 || t[r.start - 1] === "\n");
          assert.ok(fence || /^`[^`\n]*`$/.test(s), JSON.stringify(s));
          last = r.end;
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("anything unsure in a paragraph leaves it with no code", () => {
    const span = fc.constantFrom("`a.b`", "`evil.example/x`", "(`c.d`)", "**`e.f`**");
    const word = fc.constantFrom("run", "then", "x.y", "evil.example");
    const unsure = fc.constantFrom("`", "``", "\\`", "<a", "<!--", "](", "][", "]:", "|", "\r");
    fc.assert(
      fc.property(
        fc.array(fc.oneof(span, word), { minLength: 1, maxLength: 8 }),
        span,
        unsure,
        fc.nat(),
        (parts, one, bad, at) => {
          const line = [...parts, one].join(" ");
          assert.ok(codeRanges(line).length > 0, line);
          const i = at % (line.length + 1);
          const t = line.slice(0, i) + bad + line.slice(i);
          assert.deepEqual(codeRanges(t), [], JSON.stringify(t));
        },
      ),
      { numRuns: 2000 },
    );
  });
});

/**
 * CommonMark's code spans in `t` as `start:end`, each block (split at `sep`) paired on its own: a run of
 * backticks pairs with the next run of the same length in its block; one with none is literal.
 */
function pairings(t: string, sep: RegExp): string[] {
  const out: string[] = [];
  const bounds: number[] = [0];
  for (const m of t.matchAll(sep)) bounds.push(m.index, m.index + m[0].length);
  bounds.push(t.length);
  for (let b = 0; b < bounds.length; b += 2) {
    const from = bounds[b] as number;
    const to = bounds[b + 1] as number;
    const runs: Array<[number, number]> = [];
    for (const m of t.slice(from, to).matchAll(/`+/g)) runs.push([from + m.index, m[0].length]);
    for (let i = 0; i < runs.length; ) {
      const [at, n] = runs[i] as [number, number];
      const j = runs.findIndex((r, k) => k > i && r[1] === n);
      if (j < 0) {
        i++;
        continue;
      }
      const [cat] = runs[j] as [number, number];
      out.push(`${at}:${cat + n}`);
      i = j + 1;
    }
  }
  return out;
}

/** Whether `url` is one of READ's links, as the core compares them. */
function keyRead(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    u.search = "";
    u.hash = "";
    return READ.has(u.href.replace(/^(https?:\/\/[^/]+)\/$/, "$1"));
  } catch {
    return false;
  }
}

/**
 * `t` with its placeholders written out, each with tags of its own: `QUERY` as `?q=Q<n>Z` (the tag a query);
 * `HOST` as `T<n>Z.E<n>Z.zq<l>` (`<l>` letters for `n`), each label and its dot a tag, as is `LABEL`, written
 * `T<n>Z`; `IP4` as `2<nn>.2.3.4`, the tag its first octet and dot. A label's tag is found in any case (main
 * lowercased what it took for a scheme), and not where a sentence ends after its dot.
 */
function tagged(t: string): { t: string; queries: string[]; links: RegExp[] } {
  let n = 0;
  const queries: string[] = [];
  const links: RegExp[] = [];
  // Not a dot a sentence ends with (`AFTER_SENTENCE` in links.ts): a link's last dots stay plain there.
  const label = (l: string) => links.push(new RegExp(`${l}\\.(?!\\.*(?:$|[ \\t\\n\\r)\\]}'"!,;?]))`, "gi"));
  const out = t.replace(/HOST|LABEL|IP4|QUERY/g, (p) => {
    n++;
    if (p === "QUERY") {
      queries.push(`Q${n}Z`);
      return `?q=Q${n}Z`;
    }
    if (p === "IP4") {
      links.push(new RegExp(`${200 + n}\\.`, "g"));
      return `${200 + n}.2.3.4`;
    }
    if (p === "LABEL") {
      label(`T${n}Z`);
      return `T${n}Z`;
    }
    const tld = `zq${String.fromCharCode(97 + (n % 26))}${n >= 26 ? String.fromCharCode(97 + (Math.floor(n / 26) % 26)) : ""}`;
    for (const l of [`T${n}Z`, `E${n}Z`, tld]) label(l);
    return `T${n}Z.E${n}Z.${tld}`;
  });
  return { t: out, queries, links };
}

/**
 * Whether `text` holds a match of `tag` outside `code`, but one a label over 63 characters that starts with no
 * letter follows in its run of labels: no DNS name holds that label, so no client fetches a host through the
 * dot. Main's unbounded labels read a host through it (`201.2.3.4<60 letters>T2Z.E2Z.zqc`); the core, its
 * labels held to DNS's limit for speed, reads one only after it, and a long last label from its start.
 */
function live(
  text: string,
  tag: RegExp,
  code: readonly { start: number; end: number }[] = [],
  spared: (text: string, at: number) => boolean = () => false,
): boolean {
  for (const m of text.matchAll(tag)) {
    const end = m.index + m[0].length;
    if (code.some((r) => r.start <= m.index && end <= r.end)) continue;
    if (spared(text, m.index)) continue;
    const run = /^[\p{L}\p{M}\p{N}_.-]*/u.exec(text.slice(end))?.[0] ?? "";
    if (run.split(".").some((l) => l.length > 63 && !/^\p{L}/u.test(l))) continue;
    return true;
  }
  return false;
}

/** Characters URL parsing drops, as links.ts reads them. */
const DROPPED = /\p{Cf}|\p{Variation_Selector}|\u034F|\u17B4|\u17B5|[\u115F\u1160\u3164\uFFA0]/u;

/** File names' endings that are top-level domains too: a line number on them is held. */
const TLD_ENDING = /\.(?:md|py|rs|java|cc|pl|sh|fish|pub|zip|so)$/i;

/** File names' endings, as links.ts reads them. */
const FILE_ENDING =
  /\.(?:md|txt|json|ya?ml|toml|ini|cfg|conf|log|[ct]sv|xml|html?|s?css|[mc]?js|jsx|tsx?|go|py|rb|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|pl|sh|bash|zsh|fish|sql|lock|env|pem|pub|key|crt|png|jpe?g|gif|svg|webp|pdf|zip|t?gz|tar|bz2|xz|dmg|pkg|exe|dll|so|dylib|wasm|proto|graphql|vue|svelte|dart|lua|r|ipynb|mdx|rst|tex|bak|tmp|diff|patch|plist)$/i;

/**
 * Whether the label at `at` of a held text is in a name the owner's decision of 2026-12-20 leaves as written,
 * where main defanged it (`notALink` in links.ts), never with `www.`, after an `@` or with a character URL
 * parsing drops: read on from the label, a name glued to an identifier's `_`
 * and a letter or digit after a label of letters (`T1Z.E1Z.zqa_x`); a name holding a `_`, ending in one of
 * the made-up top-level domains drawn here (`zq<l>`, a run of `a`, with any letters glued on), with no port or path after it (`x_T1Z.E1Z.zqa`); or a file name, on an ending that is no top-level domain, with a
 * line number and nothing after it but a sentence's end (`T1Z.E1Z.zqa.md:8080`).
 */
function identifierAt(text: string, at: number): boolean {
  const name = /[\p{L}\p{M}\p{N}_.-]*$/u.exec(text.slice(0, at))?.[0] ?? "";
  const rest = /^[\p{L}\p{M}\p{N}_.-]*/u.exec(text.slice(at))?.[0] ?? "";
  const after = text.slice(at + rest.length);
  const whole = name + rest;
  // Never a name with `www.`, right after an `@`, or with a character URL parsing drops inside it.
  if (/www\./i.test(whole) || /@\p{Cf}*$/u.test(text.slice(0, at - name.length))) return false;
  if (DROPPED.test(whole.replace(/^[\p{M}\p{Cf}]+|[\p{M}\p{Cf}]+$/gu, ""))) return false;
  if (/^(?:[\p{L}\p{M}\p{N}-]+\.)+\p{L}{2,}_+[\p{L}\p{N}]/u.test(rest)) return true;
  const ref = /^:\d{1,5}(?:-\d{1,5})?[.:,;!?]*(?:$|[ \t\n\r)\]}'"`*~>|])/;
  if (FILE_ENDING.test(whole) && !TLD_ENDING.test(whole) && ref.test(after)) return true;
  // The made-up domain ends the name the finder takes; what follows it there is no port or path.
  const tld = /\.(?:zq|a{10})[a-z]*(?![\p{L}\p{N}]|\.[\p{L}\p{N}_])/u.exec(whole);
  if (!whole.includes("_") || !tld) return false;
  const next = text.slice(at - name.length + tld.index + tld[0].length);
  return !/^(?:\/|:\d|[?#][^\s<>"'`)\]])/.test(next);
}

/**
 * Each `://` in a held text `out` outside `code`, the core's own `hxxp(s)://` and a link the session read
 * (READ): from a scheme's start (a letter after anything but a letter, as the core reads one) to some point
 * before the word's end.
 */
function rawSchemes(out: string, code: readonly { start: number; end: number }[]): number[] {
  const raw: number[] = [];
  for (let p = out.indexOf("://"); p >= 0; p = out.indexOf("://", p + 3)) {
    if (code.some((r) => r.start <= p && p + 3 <= r.end)) continue;
    if (/(?:^|[^a-z0-9+.-])hxxps?$/i.test(out.slice(Math.max(0, p - 6), p))) continue;
    let s = p;
    while (s > 0 && /[a-z0-9+.-]/i.test(out[s - 1] as string)) s--;
    // The word's end as the core reads it: U+FEFF is a space to `\s`, but URL parsing drops it.
    let e = out.slice(p).search(/[^\S\ufeff]|[<>"'`)\]]/);
    e = e < 0 ? out.length : p + e;
    let readLink = false;
    for (let j = s; j < p && !readLink; j++) {
      if (!/[a-z]/i.test(out[j] as string) || /[a-z]/i.test(out[j - 1] ?? "")) continue;
      for (let k = p + 3; k <= e && !readLink; k++) readLink = keyRead(out.slice(j, k));
    }
    if (!readLink) raw.push(p);
  }
  return raw;
}
