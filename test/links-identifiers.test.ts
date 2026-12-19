// Safeguards §2.5, identifiers and file references (owner decision 2026-12-20): a marked session's DM reply
// leaves names that look like bare hosts but no chat client links as written (`notALink` in
// src/core/replychecks/links.ts). The fixed cases are the live report and the Lark live check of the same day
// (a post's `md` element read back through the API and in Lark's web client; card markdown links no bare host
// at all): what Lark linked stays held, and the names it didn't link are left where a rule says so. A property
// holds every reply to a model of that client: nothing it would link is left live.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { codeRanges } from "../src/core/replychecks/coderanges.ts";
import { heldAlready, heldLinks, stripLinkQueries } from "../src/core/replychecks/links.ts";

const READ = new Set(["https://docs.example.org/a"]);
/** The reply as the reply path holds it: queries stripped, then links held, code held too. */
const held = (t: string) => heldLinks(stripLinkQueries(t).text, READ).text;
/** The same with code left alone (the adapter's `linksInCode: false`, Lark's). */
const inert = (t: string) =>
  heldLinks(stripLinkQueries(t).text, READ, undefined, { linksInCode: false }).text;
const a = (n: number) => "a".repeat(n);

/** Each input with its held text, the same with code held or left alone (none of these has code). */
function check(cases: ReadonlyArray<readonly [string, string]>): void {
  for (const [input, want] of cases) {
    assert.equal(held(input), want, input);
    assert.equal(inert(input), want, input);
    assert.equal(heldAlready(want, READ), true, want);
  }
}

describe("identifiers and file references (safeguards §2.5, owner decision 2026-12-20)", () => {
  it("the report: a config namespace, file:line references and a metric name read as written", () => {
    check([
      ["acme.svc.core_conf / offline_config", "acme.svc.core_conf / offline_config"],
      ["see order_info.go:207-215 and cart_item.go:340.", "see order_info.go:207-215 and cart_item.go:340."],
      ["file.go:12-34", "file.go:12-34"],
      ["order_sync.sync.throughput", "order_sync.sync.throughput"],
      ["The metric is order_sync.sync.throughput.", "The metric is order_sync.sync.throughput."],
      // A service name with underscores, glued after its last label or inside one.
      ["acme.svc.chat_relay", "acme.svc.chat_relay"],
      ["acme.chat_relay.sync", "acme.chat_relay.sync"],
      ["user.is_admin, req.io_timeout", "user.is_admin, req.io_timeout"],
    ]);
  });

  it("a name glued to an identifier's `_` and a letter or digit after its last label, whatever its top-level domain", () => {
    // Lark linked none of these: not `example.com_x`, `acme.svc.com_conf`, `a.example.com_x/path`, `…_é`.
    check([
      ["example.com_x", "example.com_x"],
      ["acme.svc.com_conf", "acme.svc.com_conf"],
      ["a.example.com_x/path", "a.example.com_x/path"],
      ["a.example.com__x", "a.example.com__x"],
      ["a.example.com_1", "a.example.com_1"],
      ["a.example.com_\u00e9", "a.example.com_\u00e9"],
      ["(acme.svc.core_conf)", "(acme.svc.core_conf)"],
    ]);
  });

  it("a `_` before a host hides nothing: Lark links the host and the `_` part with it", () => {
    // Lark's web client linked `a_b.example.com`, `x_example.com`, `x_sync.sync.com`, `x__a.example.com`,
    // `1_a.example.com` and `x_www.example.com` whole, and `www.x_y.example.com`.
    check([
      ["x_example.com", "x_example[.]com"],
      ["a_b.example.com", "a_b[.]example[.]com"],
      ["x_sync.sync.com", "x_sync[.]sync[.]com"],
      ["x__a.example.com", "x__a[.]example[.]com"],
      ["1_a.example.com", "1_a[.]example[.]com"],
      ["x_www.example.com", "x_www[.]example[.]com"],
      ["www.x_y.example.com", "www[.]x_y[.]example[.]com"],
      ["secret_a.evil.museum", "secret_a[.]evil[.]museum"],
      ["x_docs.example.org/a", "x_docs[.]example[.]org/a"],
    ]);
  });

  it("a name holding a `_` is left only when its last label is no top-level domain", () => {
    check([
      ["x_a.throughput", "x_a.throughput"],
      ["x_a.abcd", "x_a.abcd"],
      ["x_a.throughput.", "x_a.throughput."],
      // Any root zone name, two letters, an IDN's, a fullwidth one URL parsing maps to ASCII, or a private one.
      ["x_a.dev", "x_a[.]dev"],
      ["x_a.shop", "x_a[.]shop"],
      ["x_a.app", "x_a[.]app"],
      ["x_a.uk", "x_a[.]uk"],
      ["x_a.\u0440\u0444", "x_a[.]\u0440\u0444"],
      ["x_a.xn--p1ai", "x_a[.]xn--p1ai"],
      ["x_a.\uff43\uff4f\uff4d", "x_a[.]\uff43\uff4f\uff4d"],
      ["x_a.CoM", "x_a[.]CoM"],
      // Lark linked `a.local` and `x_a.local`.
      ["x_a.local", "x_a[.]local"],
      ["x_a.onion", "x_a[.]onion"],
      ["x_a.internal", "x_a[.]internal"],
      ["x_evil.example", "x_evil[.]example"],
      // With a port or a path it is held, whatever its last label.
      ["x_a.throughput:8080", "x_a[.]throughput:8080"],
      ["x_a.throughput/p", "x_a[.]throughput/p"],
      ["x_a.throughput2", "x_a[.]throughput2"],
      ["https://x_a.throughput/p", "hxxps://x_a[.]throughput/p"],
    ]);
  });

  it("a file name with a line number or range, and nothing after it but a sentence's end", () => {
    check([
      ["name.go:12", "name.go:12"],
      [
        "config.yaml:12-34, index.js:3; (order_info.go:207-215)",
        "config.yaml:12-34, index.js:3; (order_info.go:207-215)",
      ],
      // An ending that is a top-level domain too: markdown-it links `secret.evil.md:12` with its port.
      ["README.md:12, run.py:3", "README[.]md:12, run[.]py:3"],
      ["secret.evil.md:12", "secret[.]evil[.]md:12"],
      ["x.evil.sh:8080 and x.evil.so:6379", "x[.]evil[.]sh:8080 and x[.]evil[.]so:6379"],
      ["README.md", "README.md"],
      ["at name.ts:12: the cause", "at name.ts:12: the cause"],
      ["**name.go:12**", "**name.go:12**"],
      // A path, a query, a column, more host or another name after the number: held, as a port is.
      ["name.go:12/x", "name[.]go:12/x"],
      ["evil.sh:8080/x", "evil[.]sh:8080/x"],
      ["name.go:12:5", "name[.]go:12:5"],
      ["name.go:12-34/x", "name[.]go:12-34/x"],
      ["a.go:12.evil.example", "a[.]go:12[.]evil[.]example"],
      ["a.go:1.2.3.4/x", "a[.]go:1[.]2[.]3[.]4/x"],
      ["a.go:12evil.example", "a[.]go:12evil[.]example"],
      ["a.go.:12", "a[.]go[.]:12"],
      // A port on a name that isn't a file's: held.
      ["evil.example:8080", "evil[.]example:8080"],
      ["a.example.com:8080_x", "a[.]example[.]com:8080_x"],
    ]);
  });

  it("what an identifier's `_` doesn't spare: emphasis, a dot, `www.`, an `@`, a dropped character", () => {
    // Lark linked `_a.example.com_`, `a.example.com_.` (the `_` closing emphasis) and `a.example.com._x`.
    check([
      ["_a.example.com_", "_a[.]example[.]com_"],
      ["a.example.com_.", "a[.]example[.]com_."],
      ["a.example.com_ x", "a[.]example[.]com_ x"],
      ["a.example.com_-x", "a[.]example[.]com_-x"],
      ["a.example.com._x", "a[.]example[.]com[.]_x"],
      ["www.example.com_x", "www[.]example[.]com_x"],
      ["a.www.example.com_x", "a[.]www[.]example[.]com_x"],
      ["user@example.com_x", "user@example[.]com_x"],
      ["user@x_a.throughput", "user@x_a[.]throughput"],
      ["evil.com\u200b_x", "evil[.]com\u200b_x"],
      ["evil.com_\u200bx", "evil[.]com_\u200bx"],
      ["evil.c\u200bom_x", "evil[.]com_x"],
      ["x_evil.th\u200broughput", "x_evil[.]throughput"],
      ["name.g\u200bo:12", "name[.]go:12"],
      // A Hangul filler is a letter as written, but URL parsing drops it: no identifier follows.
      ["evil.com_\u3164x", "evil[.]com_\u3164x"],
      ["evil.com_\u115fx", "evil[.]com_\u115fx"],
      ["evil.com_\uffa0", "evil[.]com_\uffa0"],
      ["https://evil.com_x", "hxxps://evil[.]com_x"],
      ["secret.evil.com_x.evil.com", "secret[.]evil[.]com_x[.]evil[.]com"],
      // A `_` inside the name with no letter or digit on a side can close emphasis opened before it.
      ["_a.example.com_-b.cd_x", "_a[.]example[.]com_-b[.]cd_x"],
      ["_a.example.com_-b.throughput", "_a[.]example[.]com_-b[.]throughput"],
      ["x a_.b.throughput", "x a_[.]b[.]throughput"],
      ["a.example.com_-x.example.comx_", "a[.]example[.]com_-x[.]example[.]comx_"],
      // A `-` inside a label after a top-level domain: Lark linked `example.com` of `example.com-x`.
      ["a.example.com-b.cd_x", "a[.]example[.]com-b[.]cd_x"],
      ["x_a.example.com-b.throughput", "x_a[.]example[.]com-b[.]throughput"],
      ["a.example.xn--p1ai-_x", "a[.]example[.]xn--p1ai-_x"],
      ["secret.evil.com-x.md:12", "secret[.]evil[.]com-x[.]md:12"],
      ["vite.config-dev.ts:12, my-svc.core_conf", "vite.config-dev.ts:12, my-svc.core_conf"],
    ]);
  });

  it("real links stay held as before: bare hosts, ports, paths, `www.`, schemes, IP literals", () => {
    check([
      ["evil.example", "evil[.]example"],
      ["evil.example:8080/x", "evil[.]example:8080/x"],
      ["www.x.yz", "www[.]x[.]yz"],
      ["www.evil.example", "www[.]evil[.]example"],
      ["https://evil.example/x", "hxxps://evil[.]example/x"],
      ["https://evil.example/a_b", "hxxps://evil[.]example/a_b"],
      ["evil.example/a_b", "evil[.]example/a_b"],
      ["evil.example/path_with_underscore", "evil[.]example/path_with_underscore"],
      ["$example.com, -example.com, example.com-x", "$example[.]com, -example[.]com, example[.]com-x"],
      ["1.2.3.4:80/x", "1[.]2[.]3[.]4:80/x"],
      ["ftp://evil.example/x_y", "ftp[:]//evil[.]example/x_y"],
    ]);
  });

  it("the bypass fixes of PRs #65 and #66 hold beside identifiers", () => {
    check([
      // #65: a run of scheme characters before `://` has its dots defanged from its first letter.
      [`x_www.201.2.3.4${a(35)}:///p`, `x_www[.]201[.]2[.]3[.]4${a(35)}[:]///p`],
      [`core_conf.201.2.3.4${a(35)}.b:///p`, `core_conf[.]201[.]2[.]3[.]4${a(35)}[.]b[:]///p`],
      [`acme.svc.core_conf${a(30)}-https:///p`, `acme.svc.core_conf${a(30)}-hxxps[:]///p`],
      // #66: a read link is kept only in its canonical form; a dot segment or a `,` before one carries data.
      ["https://docs.example.org/SECRET/../a_x", "hxxps://docs[.]example[.]org/SECRET/../a_x"],
      ["https://docs.example.org/SECRET,/../a", "hxxps://docs[.]example[.]org/SECRET,/../a"],
      ["docs.example.org/SECRET/../a", "docs[.]example[.]org/SECRET/../a"],
      ["https://docs.example.org/a", "https://docs.example.org/a"],
      ["docs.example.org/a_b", "docs[.]example[.]org/a_b"],
    ]);
  });

  it("in code, a host and a link stay as written only where code is left alone; an identifier either way", () => {
    const t = "check `acme.svc.core_conf`, `evil.example` and `https://evil.example/x`";
    assert.equal(inert(t), t);
    assert.equal(held(t), "check `acme.svc.core_conf`, `evil[.]example` and `hxxps://evil[.]example/x`");
  });

  it("property: no reply leaves a link Lark's client would make", () => {
    // Pieces a reply is made of: hosts on top-level domains a client links (each label tagged), identifiers'
    // `_` before and after, the marks the live check tried, ports and line numbers, paths, schemes, code and
    // characters URL parsing drops. The model builds in the live check's boundaries, so it can't test them:
    // the fixed cases above pin what Lark did.
    const tld = fc.constantFrom(
      "com",
      "org",
      "net",
      "io",
      "local",
      "\u0440\u0444",
      "xn--p1ai",
      "CoM",
      "md",
      "sh",
    );
    const host = fc.tuple(fc.nat(99), tld).map(([n, t]) => `T${n}Z.E${n}Z.${t}`);
    const piece = fc.constantFrom(
      ...[
        "x_",
        "_",
        "__",
        "1_",
        "$",
        "-",
        "@",
        " ",
        ".",
        "..",
        "_x",
        "_1",
        "__x",
        "_.",
        "_ ",
        "_-",
        "_\u00e9",
      ],
      ...[
        "x",
        "\u00e9",
        ":8080",
        ":12",
        ":12-34",
        "/p",
        "/a_b",
        "www.",
        "https://",
        "?q=1",
        "#f",
        "`",
        "```\n",
      ],
      ...[
        "\n",
        "*",
        "**",
        "(",
        ")",
        ".md",
        ".go",
        ".throughput",
        "_conf",
        "\u200b",
        "\ufeff",
        "\u0301",
        "\u3164",
      ],
      ...["-x", "-", ".cd", ".b", "xn--", "\u00b7", "~", "<", ">", "[a](", "\\", "'"],
    );
    const text = fc.array(fc.oneof({ arbitrary: host, weight: 2 }, { arbitrary: piece, weight: 5 }), {
      maxLength: 12,
    });
    fc.assert(
      fc.property(text, fc.boolean(), (parts, codeAlone) => {
        const t = parts.join("");
        const out = codeAlone ? inert(t) : held(t);
        const code = codeAlone ? codeRanges(out) : [];
        const why = `${JSON.stringify(t)} -> ${JSON.stringify(out)}`;
        assert.deepEqual(larkLinks(out, code), [], why);
      }),
      { numRuns: 4000 },
    );
  });
});

describe("a `_` before a link: its query and fragment go (safeguards §3, owner decision 2026-12-20)", () => {
  /** The text as a group reply goes out: every link's query string and fragment stripped. */
  const strip = (t: string) => stripLinkQueries(t).text;

  it("a host, a scheme or `www.` right after a `_` loses its query and fragment", () => {
    // The live check: Lark linked a host right after a `_` (`x_example.com`, `a_b.example.com`), and
    // `x_example.com?q=…` and `x_https://…?q=…` with their queries. `\b` reads a `_` as part of a word, so
    // both finders passed these over. Before, only `x_https://evil.example/p…`, `a_www.evil.example…`,
    // `a_b.evil.example…`, `x_-evil.example…` and `x_<U+200B>https://…` lost theirs: the bare-host finder
    // started again at a later label, after a `-` or after the dropped character.
    const cases: Array<[string, string]> = [
      ["x_evil.example?q=SECRET", "x_evil.example"],
      ["x_https://evil.example/p?q=SECRET", "x_https://evil.example/p"],
      ["a_www.evil.example?q=SECRET", "a_www.evil.example"],
      ["a_b.evil.example/p#frag", "a_b.evil.example/p"],
      ["a_b.example/p#frag", "a_b.example/p"],
      ["see x_example.com?q=SECRET.", "see x_example.com"],
      ["x__1_evil.example#SECRET", "x__1_evil.example"],
      ["x_-evil.example?q=SECRET", "x_-evil.example"],
      ["x_https://evil.example:8443/p?q=SECRET", "x_https://evil.example:8443/p"],
      ["x_https://1.2.3.4/p?q=SECRET", "x_https://1.2.3.4/p"],
      ["x_https://a_b.example/p?q=SECRET", "x_https://a_b.example/p"],
      ["x_https://evil.\u0440\u0444/p?q=SECRET", "x_https://evil.\u0440\u0444/p"],
      ["x_HTTP://intranet#SECRET", "x_HTTP://intranet"],
      ["a_www.evil.example:8080/p?q=SECRET", "a_www.evil.example:8080/p"],
      ["a_www.evil?q=SECRET", "a_www.evil"],
      // A character URL parsing drops, on either side of the `_` or inside the host.
      ["x_\u200bhttps://1.2.3.4/p?q=SECRET", "x_\u200bhttps://1.2.3.4/p"],
      ["x\u200b_https://1.2.3.4/p?q=SECRET", "x\u200b_https://1.2.3.4/p"],
      ["x_evil\u00ad.example?q=SECRET", "x_evil\u00ad.example"],
      // A fullwidth letter before the `_`, and marks the bare-host finder already started after.
      ["\uff58_evil.example?q=SECRET", "\uff58_evil.example"],
      ["x\u0301_evil.example?q=SECRET", "x\u0301_evil.example"],
      ["x\u00b7evil.example?q=SECRET x%evil.example#f", "x\u00b7evil.example x%evil.example"],
      // A digit before a scheme ends a word too, as for a marked reply's scheme; a letter doesn't.
      ["9https://intranet/p?q=SECRET", "9https://intranet/p"],
    ];
    for (const [input, want] of cases) assert.equal(strip(input), want, input);
    // A marked session's DM: stripped, then held.
    assert.equal(held("x_evil.example?q=SECRET"), "x_evil[.]example");
    assert.equal(held("x_https://1.2.3.4/p?q=SECRET"), "x_hxxps://1[.]2[.]3[.]4/p");
  });

  it("the review's hosts the bare-host finder couldn't read lose their query too", () => {
    // Labels of any script, with marks, fullwidth or ending in `_`; ports; a final dot; IPv4 addresses; and
    // endings that are an IDN's top-level domain or fullwidth ASCII letters.
    const cases: Array<[string, string]> = [
      ["caf\u00e9.example?q=SECRET", "caf\u00e9.example"],
      [
        "\u043f\u0440\u0438\u043c\u0435\u0440.example?q=SECRET",
        "\u043f\u0440\u0438\u043c\u0435\u0440.example",
      ],
      ["evil\u0301.example?q=SECRET", "evil\u0301.example"],
      ["\uff45\uff56\uff49\uff4c.example?q=SECRET", "\uff45\uff56\uff49\uff4c.example"],
      ["evil_.com?q=SECRET", "evil_.com"],
      ["x_caf\u00e9.example/p?q=SECRET", "x_caf\u00e9.example/p"],
      ["\u770bevil.example?q=SECRET", "\u770bevil.example"],
      ["evil.\u0440\u0444?q=SECRET", "evil.\u0440\u0444"],
      ["evil.\u0420\u0424/p#SECRET", "evil.\u0420\u0424/p"],
      ["evil.xn--p1ai?q=SECRET", "evil.xn--p1ai"],
      ["evil.\u4e2d\u56fd/p?q=SECRET", "evil.\u4e2d\u56fd/p"],
      ["evil.\uff43\uff4f\uff4d?q=SECRET", "evil.\uff43\uff4f\uff4d"],
      ["evil.\uff43om?q=SECRET", "evil.\uff43om"],
      ["evil.com:8080/p?q=SECRET", "evil.com:8080/p"],
      ["x_evil.com:8080/p?q=SECRET", "x_evil.com:8080/p"],
      ["evil.com:8080?q=SECRET", "evil.com:8080"],
      ["evil.com.?q=SECRET", "evil.com."],
      ["1.2.3.4/p?q=SECRET", "1.2.3.4/p"],
      ["x_1.2.3.4:80?q=SECRET", "x_1.2.3.4:80"],
      ["see order_info.go#L207-L215", "see order_info.go"],
    ];
    for (const [input, want] of cases) assert.equal(strip(input), want, input);
  });

  it("what stays: a question's `?`, an identifier with no query, and prose with no top-level domain", () => {
    const same = [
      "is it config.yaml?",
      "is it a_config.yaml?",
      "what about x_evil.example?",
      "acme.svc.core_conf and user.is_admin",
      "see order_info.go:207-215.",
      "version 1.2.3?",
      "e.g.?x",
      "\u5347\u7ea7\u5230 1.2.3.4?",
      "\u5347\u7ea7\u52301.2.3.4?\u8fd8\u662f",
      // Prose in a script written without spaces: its last label is no top-level domain.
      "\u5df2\u5408\u5e76.\u8981\u53d1\u5e03\u5417?\u6211\u89c9\u5f97\u53ef\u4ee5",
      "\u5b8c\u6210\u4e86.\u4e0b\u4e00\u6b65\u5462?\u7ee7\u7eed",
    ];
    for (const t of same) assert.equal(strip(t), t, t);
  });

  it("property: identifier-like text glued before a host or scheme with a query never keeps the query", () => {
    const ascii = fc.stringMatching(/^[a-z0-9](?:[a-z0-9_-]{0,8}[a-z0-9_])?$/);
    const label = fc.oneof(
      { arbitrary: ascii, weight: 4 },
      fc.constantFrom(
        "caf\u00e9",
        "\u043f\u0440\u0438\u043c\u0435\u0440",
        "\uff45\uff56\uff49\uff4c",
        "e\u0301vil",
        "\u4f8b\u5b50",
        "x_",
      ),
    );
    const tld = fc.oneof(
      { arbitrary: fc.stringMatching(/^[a-z]{2,8}$/), weight: 4 },
      fc.constantFrom("COM", "\u0440\u0444", "\u4e2d\u56fd", "\uff43\uff4f\uff4d", "xn--p1ai"),
    );
    const name = fc
      .tuple(fc.array(label, { minLength: 1, maxLength: 3 }), tld, fc.constantFrom("", "", "."))
      .map(([ls, t, dot]) => `${[...ls, t].join(".")}${dot}`);
    const port = fc.constantFrom("", "", ":8080", ":1");
    const path = fc.constantFrom("", "", "/", "/p", "/a_b", "/p.html", "/x/y");
    const bare = fc.tuple(fc.oneof(name, fc.constant("1.2.3.4")), port, path).map((p) => p.join(""));
    // After a scheme or `www.`, any host: an IP literal, a dotless name, an IDN, with a port or not.
    const anyHost = fc.oneof(name, label, fc.constantFrom("1.2.3.4", "evil.\u0440\u0444", "intranet"));
    const schemed = fc
      .tuple(fc.constantFrom("https://", "http://", "HTTPS://", "www."), anyHost, port, path)
      .map((p) => p.join(""));
    const prefix = fc.stringMatching(/^[A-Za-z0-9_]{0,10}_$/);
    // What else may stand between: characters URL parsing drops, marks, and the separators the review tried.
    const glue = fc.constantFrom(
      "",
      "",
      "\u200b",
      "\u00ad",
      "\ufeff",
      "\u0301",
      "\u00b7",
      "%",
      "~",
      "-",
      "\uff3f",
    );
    const before = fc.constantFrom("", " ", "see ", "(", "\n");
    const query = fc
      .tuple(fc.constantFrom("?", "#"), fc.stringMatching(/^[A-Za-z0-9=&_.-]{1,12}$/))
      .map((p) => p.join(""));
    fc.assert(
      fc.property(before, prefix, glue, fc.oneof(bare, schemed), query, (b, p, g, link, q) => {
        const t = `${b}${p}${g}${link}${q}`;
        const out = strip(t);
        assert.equal(out, `${b}${p}${g}${link}`, `${JSON.stringify(t)} -> ${JSON.stringify(out)}`);
      }),
      { numRuns: 4000 },
    );
  });
});

/**
 * The links a model of Lark's client makes in `text` outside `code`, conservative, from the live check of
 * 2026-12-20: a dotted name of labels of letters, digits, marks, `_` and inner `-` (Lark linked `a_b.example.com` whole, and the
 * host after a `$` or a `-`) ending in a top-level domain it links, followed by anything but more of a label
 * or an `_` run before a letter or digit (`example.com_x` wasn't linked; `example.com-x`, `example.com:8080`,
 * `example.com._x` and `example.com_.` were), or a dot before a label (a name on another ending, `a.example.com.md`).
 * Not in a name ending like a file, which links.ts leaves as main did. Read as written and without the characters URL parsing drops.
 */
function larkLinks(text: string, code: readonly { start: number; end: number }[]): string[] {
  let prose = "";
  let last = 0;
  for (const r of code) {
    prose += `${text.slice(last, r.start)}${" ".repeat(r.end - r.start)}`;
    last = r.end;
  }
  prose += text.slice(last);
  const label = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_-]*[\p{L}\p{M}\p{N}_])?`;
  const host = String.raw`${label}(?:\.${label})*\.(?:com|org|net|io|local|md|sh|\u0440\u0444|xn--p1ai)`;
  const re = new RegExp(`${host}(?![\\p{L}\\p{M}\\p{N}]|_+[\\p{L}\\p{N}]|\\.[\\p{L}\\p{N}])`, "giu");
  const dropped = /\p{Cf}|\p{Variation_Selector}|\u034F|\u17B4|\u17B5|[\u115F\u1160\u3164\uFFA0]/gu;
  const links: string[] = [];
  for (const t of [prose, prose.replace(dropped, "")])
    for (const m of t.matchAll(re)) {
      // A name ending like a file, with no port or line number, is §8's accepted residual, as on main
      // (`secret.evil.com-x.md`, `secret.evil.md`).
      const name = /(?:[\p{L}\p{M}\p{N}_-]+\.)*$/u.exec(t.slice(0, m.index))?.[0] ?? "";
      const rest = /^[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*/u.exec(t.slice(m.index))?.[0] ?? "";
      const after = t.slice(m.index + rest.length);
      if (!FILE_ENDING.test(name + rest) || /^:\d/.test(after)) links.push(m[0]);
    }
  return links;
}

/** File names' endings, as links.ts reads them. */
const FILE_ENDING =
  /\.(?:md|txt|json|ya?ml|toml|ini|cfg|conf|log|[ct]sv|xml|html?|s?css|[mc]?js|jsx|tsx?|go|py|rb|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|pl|sh|bash|zsh|fish|sql|lock|env|pem|pub|key|crt|png|jpe?g|gif|svg|webp|pdf|zip|t?gz|tar|bz2|xz|dmg|pkg|exe|dll|so|dylib|wasm|proto|graphql|vue|svelte|dart|lua|r|ipynb|mdx|rst|tex|bak|tmp|diff|patch|plist)$/i;
