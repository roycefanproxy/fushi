// Untrusted text in Lark markup (src/adapters/lark/escape.ts, cards.ts): escaped where it goes into a
// message, never stripped. No `@all`, hidden link, image or colour from a session's text renders, in a
// group reply, a `details` card or a `/fushi send` forward; plain text and web links still render, and
// FUSHI's own mentions and card chrome are unchanged.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { renderCard, renderMessage, stripMentions } from "../src/adapters/lark/cards.ts";
import { escapeCardMarkdown, escapePlain, escapePostMarkdown, JOINER } from "../src/adapters/lark/escape.ts";
import { type OutboundMessage, SendRefused } from "../src/core/adapter/contract.ts";
import { normaliseForward } from "../src/core/commands/send.ts";
import {
  cardChars,
  POST_CARD_MAX_CHARS,
  POST_CARD_SECTIONS_MAX,
  postMessage,
} from "../src/core/replychecks/fields.ts";

/** The nested mention of everyone a one-pass strip turned into `<at id=all></at>` (the live bug). */
const NESTED_ALL = "<a<at>t id=all><<at>/at>";

/** Tags whose link target, colour or person isn't shown as text. */
const HIDDEN = [
  "<a href='https://evil.example.test/x?d=1'>the docs</a>",
  "<link url='https://evil.example.test' pc_url='https://a.test' ios_url='https://b.test' android_url='https://c.test'>docs</link>",
  "<number_tag url='https://evil.example.test'>1</number_tag>",
  "<local_datetime millisecond='1700000000000' format_type='date_num' link='https://evil.example.test'></local_datetime>",
  "<font color='white'>hidden text</font>",
  "<person id='ou_someone' show_name=true></person>",
  "<at id=all></at>",
  '<at user_id="all">everyone</at>',
];

const openIds: Record<string, string> = { "lark:on_alice": "ou_alice" };
const openIdOf = (p: string) => openIds[p];
const stickerKey = (r: string) => r;

/** The `md` element's text of a rendered `text` message (a post), or the plain text message's text. */
function postText(m: OutboundMessage, plain = false): string {
  const r = renderMessage(m, stickerKey, openIdOf, { plain });
  const c = JSON.parse(r.content) as { text?: string; en_us?: { content: { text: string }[][] } };
  return r.msgType === "post" ? (c.en_us?.content[0]?.[0]?.text ?? "") : (c.text ?? "");
}

type El = { tag?: string; content?: string; header?: { title?: El }; elements?: El[]; text?: El };
/** Every `markdown` element's content in a rendered card, panels' headers included. */
function cardMarkdowns(card: object): string[] {
  const out: string[] = [];
  const walk = (e: El | undefined) => {
    if (!e) return;
    if (e.tag === "markdown" && typeof e.content === "string") out.push(e.content);
    walk(e.header?.title);
    for (const x of e.elements ?? []) walk(x);
  };
  for (const e of (card as { body: { elements: El[] } }).body.elements) walk(e);
  return out;
}

/** Whether a post's text opens a tag: a `<` not followed by the joiner. */
const opensTag = (s: string) => /<(?!\u2060)/.test(s);

const details = (text: string): OutboundMessage => ({
  form: "details",
  title: `Status ${text}`,
  summary: `Summary ${text}`,
  sections: [{ title: `Section ${text}`, body: `Body ${text}` }],
});

describe("Lark escaping: no markup from a session's text", () => {
  it("the nested @all: inbound strip runs until none is left; outbound it shows as written", () => {
    assert.equal(stripMentions(NESTED_ALL), "", "one pass left `<at id=all></at>`");
    const post = postText({ form: "text", text: `Done ${NESTED_ALL}` });
    assert.equal(post, `Done <${JOINER}a<${JOINER}at>t id=all><${JOINER}<${JOINER}at>/at>`);
    assert.ok(!opensTag(post));
  });

  it("a group reply (a post quoting the asker): only the core's mention is markup", () => {
    for (const plain of [false, true]) {
      const text = postText(
        { form: "text", text: `Deploy done ${NESTED_ALL} ${HIDDEN.join(" ")}`, mention: ["lark:on_alice"] },
        plain,
      );
      assert.ok(text.startsWith('<at user_id="ou_alice"></at> Deploy done '), "FUSHI's own mention");
      assert.ok(!opensTag(text.slice('<at user_id="ou_alice"></at>'.length)), text);
    }
  });

  it("a mention is never `all` or anything but an open ID, whatever the core's list holds", () => {
    const ids: Record<string, string> = { a: "all", b: 'ou_x" id="all', c: "ou_ok" };
    const r = renderMessage(
      { form: "text", text: "hi", mention: ["a", "b", "c"] },
      stickerKey,
      (p) => ids[p],
    );
    assert.equal(
      (JSON.parse(r.content) as { en_us: { content: { text: string }[][] } }).en_us.content[0]?.[0]?.text,
      '<at user_id="ou_ok"></at> hi',
    );
  });

  it("a details card: every field, no tag in any markdown element, the header plain", () => {
    const card = renderCard(details(`${NESTED_ALL} ${HIDDEN.join(" ")}`) as never) as {
      header: { title: { tag: string; content: string } };
      config: { summary: { content: string } };
    };
    const mds = cardMarkdowns(card).map(String);
    assert.equal(mds.length, 3, "summary, the section's title and its body");
    for (const m of mds) assert.ok(!m.includes("<"), m);
    assert.ok(mds[0]?.startsWith("Summary &#60;a&#60;at>t id=all>"), String(mds[0]));
    assert.ok(
      mds[1]?.startsWith("**Section &#60;a&#60;at>t id=all>") && mds[1].endsWith("**"),
      String(mds[1]),
    );
    assert.ok(mds[2]?.startsWith("Body &#60;a&#60;at>t id=all>"), String(mds[2]));
    assert.equal(card.header.title.tag, "plain_text");
    assert.ok(!opensTag(card.header.title.content));
    assert.ok(!opensTag(card.config.summary.content));
  });

  it("each hidden-link tag shows as text, in a card and in a post", () => {
    for (const tag of HIDDEN) {
      const card = escapeCardMarkdown(tag);
      assert.ok(!card.includes("<"), card);
      assert.ok(card.startsWith("&#60;"), card);
      const post = postText({ form: "text", text: tag });
      assert.ok(!opensTag(post), post);
      assert.equal(post.replaceAll(JOINER, ""), tag, "the text is as written, apart from the joiners");
    }
  });

  it("code in a card shows as written: the joiner inside fences and inline spans, entities outside", () => {
    const text =
      "Use `a<b` here, <b>not</b> there.\n```ts\nconst x: Array<string> = [];\n![x](k)\n```\nafter <i>";
    assert.equal(
      escapeCardMarkdown(text),
      `Use \`a<${JOINER}b\` here, &#60;b>not&#60;/b> there.\n\`\`\`ts\nconst x: Array<${JOINER}string> = [];\n!${JOINER}[x]${JOINER}(k)\n\`\`\`\nafter &#60;i>`,
    );
    // An unclosed fence: the rest is code, still escaped.
    assert.ok(!opensTag(escapeCardMarkdown("```\n<at id=all></at>")));
  });

  it("a tel link and an image by key don't render; a web link does", () => {
    assert.equal(escapeCardMarkdown("[call me](tel://12345)"), "[call me]&#40;tel://12345)");
    assert.equal(escapePostMarkdown("[call me](tel://12345)"), `[call me]${JOINER}(tel://12345)`);
    assert.equal(escapeCardMarkdown("![x](img_v2_key)"), "&#33;[x]&#40;img_v2_key)");
    assert.equal(escapePostMarkdown("![x](img_v2_key)"), `!${JOINER}[x]${JOINER}(img_v2_key)`);
    const web = "See [the runbook](https://docs.example.test/run) and [two](HTTP://x.test/a).";
    assert.equal(escapeCardMarkdown(web), web);
    assert.equal(escapePostMarkdown(web), web);
  });

  it("an entity the text spells can't be decoded into a tag", () => {
    const spelled = "&#60;at id=all&#62; &lt;at id=all&gt; &#x3c;b&#x3e; and A & B; &amp";
    assert.equal(
      escapePostMarkdown(spelled),
      `&${JOINER}#60;at id=all&${JOINER}#62; &${JOINER}lt;at id=all&${JOINER}gt; &${JOINER}#x3c;b&${JOINER}#x3e; and A & B; &amp`,
    );
    assert.ok(!/&#|&lt/.test(escapeCardMarkdown(spelled).replaceAll("&#60;", "")));
  });

  it("plain text and markdown render as before", () => {
    const md = "**Deploy done** in region A.\n- 3 hosts\n- `retry` on 503\n> quoted\n1. one\n\nA & B, x > y.";
    assert.equal(escapeCardMarkdown(md), md);
    assert.equal(escapePostMarkdown(md), md);
    assert.equal(postText({ form: "text", text: md }), md);
    assert.equal(cardMarkdowns(renderCard(details("ok") as never))[0], "Summary ok");
  });

  it("FUSHI's own card chrome is unchanged: bold titles, the muted line, a code block's fence", () => {
    const replaced = renderCard({
      form: "controls",
      state: "replaced",
      status: "Replaced <at id=all></at>",
      buttons: [],
      token: { purpose: "controls", refId: "c", hash: "h", nonce: "n" },
    } as never) as { body: { elements: { content: string }[] } };
    assert.equal(
      replaced.body.elements[0]?.content,
      "<font color='grey'>Replaced &#60;at id=all>&#60;/at></font>",
    );
    const approval = renderCard({
      form: "approval",
      title: "Run it?",
      summary: "**Bash**",
      action: "echo '<at id=all></at>' ```",
      reasons: ["writes <font color=red>x</font>"],
      buttons: [],
      token: { purpose: "approval", refId: "a", hash: "h", nonce: "n" },
    } as never);
    const [summary, action, reasons] = cardMarkdowns(approval);
    assert.equal(summary, "**Bash**");
    assert.equal(action, `\`\`\`\necho '<${JOINER}at id=all><${JOINER}/at>' ˋˋˋ\n\`\`\``);
    assert.equal(reasons, "- writes &#60;font color=red>x&#60;/font>");
  });

  it("a /fushi send forward keeps showing links as `text (URL)`, then renders escaped", () => {
    const forward = normaliseForward(`[the log](https://ci.example.test/run/7?t=1) ${NESTED_ALL} ![x](k)`);
    assert.equal(forward, `the log (https://ci.example.test/run/7) ${NESTED_ALL} ![x](k)`);
    const post = postText({ form: "text", text: forward });
    assert.ok(!opensTag(post));
    assert.ok(post.includes("the log (https://ci.example.test/run/7)"));
    assert.ok(post.includes(`!${JOINER}[x]${JOINER}(k)`));
  });

  it("a card over Lark's 30 KB is refused, never cut; a card post at its cap always fits", () => {
    const sections = Array.from({ length: 10 }, (_, i) => ({
      title: `Section ${i}`,
      body: "x".repeat(3900),
    }));
    const big: OutboundMessage = { form: "details", title: "Big", summary: "s", sections };
    assert.throws(
      () => renderMessage(big, stickerKey, openIdOf),
      (e: unknown) => {
        return e instanceof SendRefused && /over its 30 KB limit/.test(e.message);
      },
    );
    // The worst characters for size: escaped ones, quotes (escaped twice in the request body), CJK, controls.
    for (const ch of ["<", '"', "界", "\u0001", "\\"]) {
      const per = Math.floor(POST_CARD_MAX_CHARS / 22);
      const fill = ch.repeat(per);
      const card = postMessage({
        title: fill,
        summary: fill,
        sections: Array.from({ length: POST_CARD_SECTIONS_MAX }, () => ({ title: fill, body: fill })),
      });
      assert.ok(card.ok, JSON.stringify(ch));
      assert.ok(cardChars(card.message) <= POST_CARD_MAX_CHARS);
      const r = renderMessage(card.message, stickerKey, openIdOf);
      assert.equal(r.msgType, "interactive", JSON.stringify(ch));
    }
    // One field holding the whole budget fits too.
    for (const ch of ["<", '"', "界", "\u0001"]) {
      const card = postMessage({ title: "T", summary: ch.repeat(POST_CARD_MAX_CHARS - 1) });
      assert.ok(card.ok);
      assert.equal(renderMessage(card.message, stickerKey, openIdOf).msgType, "interactive");
    }
  });

  it("property: no escaped text opens a tag, an image or a non-web link, in either dialect", () => {
    const piece = fc.constantFrom(
      "<",
      "at",
      " id=all",
      ">",
      "</",
      "!",
      "[",
      "]",
      "(",
      ")",
      "tel://1",
      "&#60;",
      "x",
      " ",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
        const s = parts.join("");
        const card = escapeCardMarkdown(s);
        const post = escapePostMarkdown(s);
        return (
          !opensTag(card) &&
          !card.includes("![") &&
          !/\]\((?!https?:\/\/)/i.test(card) &&
          !/&#(?!60;|33;|40;)/.test(card) &&
          !opensTag(escapeCardMarkdown(`\`\`\`\n${s}`)) &&
          !opensTag(post) &&
          !post.includes("![") &&
          !/\]\((?!https?:\/\/)/i.test(post) &&
          !/&#/.test(post) &&
          post.replaceAll(JOINER, "") === s &&
          !opensTag(escapePlain(s))
        );
      }),
    );
  });
});
