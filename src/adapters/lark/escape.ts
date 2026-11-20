// Untrusted text in Lark markup (safeguards §3): text a session, the model or another person wrote is
// escaped where it is put into a message, never stripped, so it shows as written and none of it renders as
// markup. FUSHI's own markup (its mentions of the people a reply answers, its card chrome) is added around
// the escaped text, so it keeps working.
//
// What is neutralised, in every dialect:
// - every `<`, so no tag opens: `<at id=all>` (a mention of everyone), `<a href>`, `<link url pc_url
//   ios_url android_url>`, `<number_tag url>`, `<local_datetime link>` (links whose target isn't shown),
//   `<font color>` (it can hide text), `<person id>`, `<text_tag>`, `<raw>`;
// - `![`, so no image renders from a key (`![hover](image_key)`);
// - a markdown link whose target isn't `http://` or `https://` (`[call](tel://…)`, which shows no target).
//   A web link, `[text](https://…)`, stays a link.
//
// Two dialects, two ways to neutralise:
// - Card markdown (the JSON 2.0 `markdown` element), outside code: Lark documents HTML entities for showing
//   these characters literally ("需要对特殊字符进行 HTML 转义，才可正常展示": `<` as `&#60;`, `!` as `&#33;`,
//   `(` as `&#40;`; the rich-text component's page on open.feishu.cn). So entities are used. An entity the
//   text itself spells gets a joiner after its `&` (below), so it shows as written too. Inside code (a
//   fenced block, an inline span), where Lark may show an entity as written, the joiner instead.
// - A rich-text post's `md` element and a plain text message: Lark documents no entity handling there. An
//   entity could show as written (`&#60;`), or be decoded before the tags are parsed, which would make it
//   markup again. So a word joiner (U+2060, invisible, not whitespace) goes after the character instead:
//   `<`, the joiner, `at` opens no tag, and the text looks the same. An entity the text itself spells (`&#60;at …`) gets the
//   joiner after its `&`, so it can't be decoded into a tag either.
// - Plain text (a card's `plain_text` fields, a code block's content): the joiner after `<` only, as a
//   second line of defence; Lark documents no markup there.

/** U+2060 WORD JOINER: no width, no line break, not whitespace to a parser. */
export const JOINER = "\u2060";

/** `](` whose target isn't a web link (a `tel://` link, an image key, anything not http or https). */
const NON_WEB_LINK = /\]\((?!https?:\/\/)/gi;
/** An `&` that starts an entity: `&#60;`, `&#x3c;`, `&lt;`. */
const ENTITY_START = /&(?=#[0-9]{1,7};|#x[0-9a-f]{1,6};|[a-z][a-z0-9]{1,31};)/gi;

/** A fence line: ``` or ~~~ after at most three spaces. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
/** An inline code span: a run of backticks, its text, the same run. */
const CODE_SPAN = /(?<!`)(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g;

/**
 * Untrusted text inserted into card markdown (a JSON 2.0 `markdown` element), shown as written. Outside
 * code, entities; inside a fenced block or an inline code span, where Lark may show an entity as written,
 * the joiner (`escapePostMarkdown`), which is safe whether or not code is parsed for tags.
 */
export function escapeCardMarkdown(text: string): string {
  let fence: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const m = FENCE_LINE.exec(line);
      if (fence !== undefined) {
        const mark = m?.[1];
        if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark)
          fence = undefined;
        return escapePostMarkdown(line);
      }
      if (m?.[1]) {
        fence = m[1];
        return escapePostMarkdown(line);
      }
      let out = "";
      let at = 0;
      for (const span of line.matchAll(CODE_SPAN)) {
        const start = span.index ?? 0;
        out += cardProse(line.slice(at, start)) + escapePostMarkdown(span[0]);
        at = start + span[0].length;
      }
      return out + cardProse(line.slice(at));
    })
    .join("\n");
}

/** Card markdown outside code: the entities Lark documents. */
function cardProse(text: string): string {
  return text
    .replace(ENTITY_START, `&${JOINER}`)
    .replace(/</g, "&#60;")
    .replace(/!\[/g, "&#33;[")
    .replace(NON_WEB_LINK, "]&#40;");
}

/** Untrusted text inserted into a rich-text post's `md` element or a plain text message, shown as written. */
export function escapePostMarkdown(text: string): string {
  return text
    .replace(ENTITY_START, `&${JOINER}`)
    .replace(/</g, `<${JOINER}`)
    .replace(/!\[/g, `!${JOINER}[`)
    .replace(NON_WEB_LINK, `]${JOINER}(`);
}

/** Untrusted text in a field Lark shows as plain text (a card's `plain_text`, a code block's content). */
export function escapePlain(text: string): string {
  return text.replace(/</g, `<${JOINER}`);
}
