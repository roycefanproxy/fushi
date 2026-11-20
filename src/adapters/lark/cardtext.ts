// Lark cards someone else sent (`msg_type: interactive`: alert bots, CI and deploy bots) as readable text.
// Three shapes reach the adapter, all handled by one recursive walk:
// - the simplified card the message APIs give back (`im.v1.message.list`/`get`, verified live):
//   `{title, elements: [[inline…], …]}`, a title and rows of inline elements (text, a, at, img, button, hr…);
// - the full card JSON as it was sent, 1.0 (`header`, `elements` of `div`/`markdown`/`note`/`column_set`/
//   `action`/`img`/`hr`…, or `i18n_elements`) and 2.0 (`schema: "2.0"`, `header`, `body.elements`, with
//   `collapsible_panel`, `table`, `form`…);
// - either wrapped as a JSON string (`user_dsl`, `json_card`, `card`).
// The text: the title on the first line, then one line per row or block; a row that lists labelled fields as
// runs (`Label:`, ` value`, `Label:`, ` value`…) gets a line per `Label: value`. Links as `text (url)` with
// the URL whole, mentions as the message's mention keys (`@_user_1`, mapped by the caller like a text message's) or
// `@name`, FUSHI's own mention removed, buttons as `[button: label]` (with the URL of a link button), `hr` as
// `---`, collapsed panels expanded under their title. Images aren't in the text: their keys come back for
// the message's attachments, like a post's. Markup is stripped and no mention markup survives: card text is
// untrusted like any message text. At most `CARD_TEXT_MAX` characters, then `(+N more)` lines; the links in
// what was cut follow in their own section, at most `CARD_LINKS_MAX` characters more (a link's ID
// parameters are kept even when the card is long: a URL too long for the room keeps only its short
// parameters).
import { stripMentions } from "./cards.ts";

/** A card's text is cut to this many characters, its `(+N more)` marker included. */
export const CARD_TEXT_MAX = 4_000;
/** The links in the cut part of a card's text: at most this many characters more. */
export const CARD_LINKS_MAX = 4_000;
/** A query parameter value longer than this is left out (`name=…`) when its URL is too long for the room. */
const PARAM_VALUE_MAX = 64;
/** Blocks nested deeper than this are not read (a card is a few levels deep). */
const MAX_DEPTH = 24;
/** Elements read per card at most; the rest are ignored. */
const MAX_NODES = 5_000;

export interface CardTextOptions {
  /** The mention keys the message carries (`@_user_1`): an `at` naming one stays the key, else `@name`. */
  mentionKeys?: ReadonlySet<string>;
  /** FUSHI's own open_id: its mention is removed. */
  botOpenId?: string | undefined;
  /** Defaults to `CARD_TEXT_MAX`. */
  max?: number;
  /** The links section's budget past `max`; defaults to `CARD_LINKS_MAX`. */
  linksMax?: number;
}

export interface CardText {
  text: string;
  /** The image keys the card shows, in order, each once. */
  imageKeys: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;

function parseObj(v: unknown): Obj | undefined {
  if (isObj(v)) return v;
  if (typeof v !== "string" || !v.trimStart().startsWith("{")) return undefined;
  try {
    const o = JSON.parse(v) as unknown;
    return isObj(o) ? o : undefined;
  } catch {
    return undefined;
  }
}

/** One locale of an i18n map: English, then Chinese, then whichever comes first. */
function pickLocale(v: unknown): unknown {
  if (!isObj(v)) return undefined;
  for (const k of ["en_us", "zh_cn"]) if (v[k] !== undefined) return v[k];
  return Object.values(v)[0];
}

/** The card itself: unwrapped from the string-JSON fields the APIs may put it in. */
function unwrap(c: Obj, depth = 0): Obj {
  if (depth > 3) return c;
  for (const k of ["user_dsl", "json_card", "card"]) {
    const inner = parseObj(c[k]);
    if (inner && (inner.elements || inner.body || inner.header || inner.i18n_elements || inner.title))
      return unwrap(inner, depth + 1);
  }
  return c;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const n =
      e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}

const attr = (attrs: string, name: string): string | undefined =>
  new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")
    .exec(attrs)
    ?.slice(1)
    .find((x) => x !== undefined);

/** Tags Lark markdown may carry, removed (their content kept). */
const MD_TAGS =
  /<\/?(?:font|text_tag|local_datetime|number_tag|link|a|b|i|u|s|strong|em|del|span|person|raw|img|emoji|standard_icon|p|div)\b[^>]*>/gi;
/** A URL as the text shows it: never cut. */
const URL = /https?:\/\/[^\s)\]]+/g;
/** A run that is a field's label: short text ending with a colon, no other colon in it. */
const LABEL_RUN = /^[^\n:：]{1,60}[:：]$/u;

type Inline = { text: string; word: boolean; label?: boolean };

class Walk {
  readonly lines: string[] = [];
  readonly imageKeys: string[] = [];
  #nodes = 0;
  readonly #o: CardTextOptions;
  constructor(o: CardTextOptions) {
    this.#o = o;
  }

  /** Counts one element; false once the card had too many. */
  tick(): boolean {
    return ++this.#nodes <= MAX_NODES;
  }

  push(text: string | undefined): void {
    if (text === undefined) return;
    for (const line of text.split("\n")) if (line.trim() !== "") this.lines.push(line);
  }

  image(el: Obj): void {
    for (const key of [str(el.img_key), str(el.image_key), str(el.file_key)])
      if (key && !this.imageKeys.includes(key)) {
        this.imageKeys.push(key);
        return;
      }
  }

  /** An `at`: the mention key the message maps, `@all`, `@name`, or nothing for FUSHI itself. */
  mention(id: string | undefined, name: string | undefined): string {
    const o = this.#o;
    if (id !== undefined && o.botOpenId !== undefined && id === o.botOpenId) return "";
    if (id?.startsWith("@_") && (o.mentionKeys === undefined || o.mentionKeys.has(id))) return id;
    if (id === "all" || id === "@all") return "@all";
    const n = name?.replace(/\s+/g, " ").trim();
    return n ? `@${n}` : "@someone";
  }

  /** Lark markdown (`markdown`, `lark_md`) as plain text. */
  markdown(s: string): string {
    return decodeEntities(s)
      .replace(/<at\b([^>]*)>([^<]*)(?:<\/at>)?/gi, (_m, attrs: string, inner: string) =>
        this.mention(
          attr(attrs, "id") ?? attr(attrs, "user_id") ?? attr(attrs, "open_id") ?? attr(attrs, "email"),
          inner.trim() || undefined,
        ),
      )
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<(?:link|a)\b([^>]*)>([^<]*)<\/(?:link|a)>/gi, (_m, attrs: string, inner: string) =>
        link(inner, attr(attrs, "url") ?? attr(attrs, "href") ?? attr(attrs, "pc_url")),
      )
      .replace(MD_TAGS, "")
      .replace(/!\[([^\]]*)\]\(([^)\s]*)\)/g, (_m, alt: string) => alt)
      .replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_m, t: string, u: string) => link(t, u))
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/^#{1,6}\s+/gm, "");
  }

  /** A text object (`plain_text`/`lark_md`, i18n), or a plain string. */
  text(v: unknown): string | undefined {
    if (typeof v === "string" || typeof v === "number") return str(v);
    if (!isObj(v)) return undefined;
    const i18n = pickLocale(v.i18n) ?? pickLocale(v.i18n_content);
    const s = str(v.content) ?? str(v.text) ?? str(i18n);
    if (s === undefined) return isObj(v.text) ? this.text(v.text) : undefined;
    return v.tag === "lark_md" || v.tag === "markdown" ? this.markdown(s) : s;
  }

  button(el: Obj): string {
    const label = this.text(el.text)?.replace(/\s+/g, " ").trim();
    const behaviour = Array.isArray(el.behaviors)
      ? (el.behaviors as unknown[]).find((b) => isObj(b) && b.type === "open_url")
      : undefined;
    const url =
      urlOf(el.url) ??
      urlOf(el.multi_url) ??
      (isObj(behaviour) ? (str(behaviour.default_url) ?? str(behaviour.pc_url)) : undefined);
    const shown = label ? `button: ${label}` : "button";
    return url && url !== label ? `[${shown} (${url})]` : `[${shown}]`;
  }

  /** One inline element (a simplified row's, a note's or an action's) as text. */
  inline(el: unknown, depth: number): Inline {
    if (!isObj(el) || !this.tick() || depth > MAX_DEPTH) return { text: "", word: true };
    switch (el.tag) {
      case "text":
      case "plain_text":
        return labelled(this.text(el) ?? "");
      case "md":
      case "lark_md":
      case "markdown":
        return labelled(this.markdown(str(el.text) ?? str(el.content) ?? ""));
      case "a":
      case "link":
        return { text: link(this.text(el) ?? "", urlOf(el.href) ?? urlOf(el.url)), word: true };
      case "at":
        return {
          text: this.mention(str(el.user_id) ?? str(el.id), str(el.user_name) ?? str(el.name)),
          word: true,
        };
      case "emotion":
        return { text: `:${str(el.emoji_type) ?? ""}:`, word: true };
      case "img":
      case "image":
      case "media":
        this.image(el);
        return { text: "", word: true };
      case "button":
        return { text: this.button(el), word: false };
      case "hr":
      case "divider":
        return { text: "\n---\n", word: true };
      case "code_block":
        return { text: `\n${str(el.text) ?? ""}\n`, word: true };
      default: {
        // Anything else that carries text (a block inside a row, such as a note): its lines.
        const sub = new Walk(this.#o);
        sub.#nodes = this.#nodes;
        sub.block(el, depth + 1);
        this.#nodes = sub.#nodes;
        for (const k of sub.imageKeys) if (!this.imageKeys.includes(k)) this.imageKeys.push(k);
        return { text: sub.lines.join("\n"), word: false };
      }
    }
  }

  /**
   * Inline elements joined: words as they are (Lark splits text into runs), buttons apart by a space, and a
   * field's label (`Label:`) after other runs on a new line, so each `Label: value` is a line of its own.
   */
  row(items: readonly unknown[], depth: number, sep = ""): string {
    let out = "";
    let prevWord = true;
    for (const it of items) {
      const { text, word, label } = this.inline(it, depth + 1);
      if (text === "") continue;
      if (label && out.trim() !== "" && !out.endsWith("\n")) {
        out = `${out.trimEnd()}\n${text.trimStart()}`;
        prevWord = word;
        continue;
      }
      const glue =
        out === "" || /\s$/.test(out) || /^\s/.test(text) ? "" : sep || (prevWord && word ? "" : " ");
      out += glue + text;
      prevWord = word;
    }
    return out;
  }

  /** A list of blocks, or of simplified rows (arrays of inline elements). */
  blocks(list: unknown, depth: number): void {
    if (!Array.isArray(list) || depth > MAX_DEPTH) return;
    for (const item of list) {
      if (Array.isArray(item)) {
        if (this.tick()) this.push(this.row(item, depth));
      } else this.block(item, depth + 1);
    }
  }

  block(el: unknown, depth: number): void {
    if (!isObj(el) || depth > MAX_DEPTH || !this.tick()) return;
    switch (el.tag) {
      case "div": {
        this.push(this.text(el.text));
        for (const f of Array.isArray(el.fields) ? el.fields : [])
          if (isObj(f) && this.tick()) this.push(this.text(f.text));
        if (isObj(el.extra)) this.push(this.row([el.extra], depth));
        return;
      }
      case "markdown":
      case "lark_md":
      case "md":
        this.push(this.markdown(str(el.content) ?? str(el.text) ?? ""));
        return;
      case "text":
      case "plain_text":
        this.push(this.text(el));
        return;
      case "hr":
      case "divider":
        this.lines.push("---");
        return;
      case "note":
        this.push(this.row(Array.isArray(el.elements) ? el.elements : [], depth, " "));
        return;
      case "action":
        this.push(this.row(Array.isArray(el.actions) ? el.actions : [], depth, " "));
        return;
      case "img":
      case "image":
        this.image(el);
        return;
      case "img_combination":
        for (const im of Array.isArray(el.img_list) ? el.img_list : []) if (isObj(im)) this.image(im);
        return;
      case "button":
        this.lines.push(this.button(el));
        return;
      case "a":
      case "link":
      case "at":
      case "emotion":
        this.push(this.row([el], depth));
        return;
      case "code_block":
        this.push(str(el.text));
        return;
      case "column_set":
        for (const col of Array.isArray(el.columns) ? el.columns : []) this.block(col, depth + 1);
        if (isObj(el.action)) this.block(el.action, depth + 1);
        return;
      case "collapsible_panel": {
        const header = isObj(el.header) ? el.header : {};
        this.push(this.text(header.title) ?? this.text(el.title));
        this.blocks(el.elements, depth);
        return;
      }
      case "table":
        this.table(el);
        return;
      case "chart": {
        const spec = isObj(el.chart_spec) ? el.chart_spec : {};
        const title = this.text(isObj(spec.title) ? spec.title.text : undefined);
        this.lines.push(title ? `[chart: ${title}]` : "[chart]");
        return;
      }
      case "checker": {
        const t = this.text(el.text);
        if (t) this.lines.push(`[${el.checked === true ? "x" : " "}] ${t}`);
        return;
      }
      case "person":
      case "person_list":
      case "avatar":
      case "input":
      case "select_static":
      case "multi_select_static":
      case "select_person":
      case "multi_select_person":
      case "select_img":
      case "overflow":
      case "date_picker":
      case "picker_time":
      case "picker_datetime":
        // Controls and avatars: nothing to read.
        return;
      default:
        // `column`, `form`, `interactive_container` and anything unknown: whatever text it holds.
        if (el.tag !== "column" && el.tag !== "form" && el.tag !== "interactive_container") {
          this.push(this.text(el.text) ?? this.text(el.content) ?? this.text(el.title));
          for (const f of Array.isArray(el.fields) ? el.fields : [])
            if (isObj(f) && this.tick()) this.push(this.text(f.text));
        }
        this.blocks(el.elements, depth);
        if (Array.isArray(el.columns)) for (const col of el.columns) this.block(col, depth + 1);
        if (Array.isArray(el.actions)) this.push(this.row(el.actions, depth, " "));
    }
  }

  table(el: Obj): void {
    const cols = (Array.isArray(el.columns) ? el.columns : []).filter(isObj);
    const names = cols.map((c) => str(c.name) ?? "");
    const head = cols.map((c, i) => this.text(c.display_name) ?? names[i] ?? "").join(" | ");
    if (head.replace(/[\s|]/g, "") !== "") this.lines.push(head);
    for (const row of Array.isArray(el.rows) ? el.rows : []) {
      if (!isObj(row) || !this.tick()) continue;
      const cells = names.map((n) => cell(row[n], (v) => this.text(v)));
      this.lines.push(cells.join(" | "));
    }
  }
}

function urlOf(v: unknown): string | undefined {
  if (typeof v === "string") return str(v);
  if (!isObj(v)) return undefined;
  return str(v.url) ?? str(v.pc_url) ?? str(v.android_url) ?? str(v.ios_url);
}

/** A text run, marked when it is a field's label. */
function labelled(text: string): Inline {
  return { text, word: true, ...(LABEL_RUN.test(text.trim()) ? { label: true } : {}) };
}

/** A link as `text (url)`; the URL alone when the text is empty or the URL itself. */
function link(text: string, url: string | undefined): string {
  const t = text.trim();
  if (!url) return t;
  return t === "" || t === url ? url : `${t} (${url})`;
}

function cell(v: unknown, text: (v: unknown) => string | undefined): string {
  if (Array.isArray(v)) return v.map((x) => cell(x, text)).join(", ");
  if (isObj(v)) return text(v.text) ?? text(v) ?? text(v.name) ?? "";
  return text(v) ?? (typeof v === "boolean" ? String(v) : "");
}

/**
 * Never mention markup: `stripMentions`, then any `<at` left defused, with no word boundary required
 * (the property test found `<at` + `0` from two elements joining into `<at0`, which `\b` let through).
 */
function defuse(text: string): string {
  return stripMentions(text).replace(/<(\/?)(at)/gi, "‹$1$2");
}

/**
 * Lines within `max` characters, the marker included; a long line is cut, never inside a URL. `cut` is what
 * was left out (the rest of a cut line, the lines after it).
 */
function capLines(lines: readonly string[], max: number): { text: string; cut: string[] } {
  const out: string[] = [];
  let len = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const sep = out.length > 0 ? 1 : 0;
    const after = lines.length - i - 1;
    const tail = after > 0 ? `\n(+${after} more)`.length : 0;
    if (len + sep + line.length + tail <= max) {
      out.push(line);
      len += sep + line.length;
      continue;
    }
    // This line doesn't fit: as much of it as there is room for (never cutting a URL), then the rest counted.
    const room = max - len - sep - 1 - tail;
    if (room >= 16) {
      let cut = room;
      for (const m of line.matchAll(URL)) {
        const start = m.index ?? 0;
        if (start < cut && start + m[0].length > cut) cut = start;
      }
      const head = line.slice(0, cut).trimEnd();
      if (head !== "") {
        out.push(`${head}…`);
        if (after > 0) out.push(`(+${after} more)`);
        return { text: out.join("\n"), cut: [line.slice(cut), ...lines.slice(i + 1)] };
      }
    }
    out.push(`(+${after + 1} more)`);
    return { text: out.join("\n"), cut: lines.slice(i) };
  }
  return { text: out.join("\n"), cut: [] };
}

/** A URL in at most `room` characters: whole, else with its long parameter values left out; or nothing. */
function fitUrl(url: string, room: number): string | undefined {
  if (url.length <= room) return url;
  const q = url.indexOf("?");
  if (q < 0) return undefined;
  const hash = url.indexOf("#", q);
  const params = url
    .slice(q + 1, hash < 0 ? undefined : hash)
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const eq = p.indexOf("=");
      return eq >= 0 && p.length - eq - 1 > PARAM_VALUE_MAX ? `${p.slice(0, eq)}=…` : p;
    });
  const short = `${url.slice(0, q)}?${params.join("&")}`;
  return short.length <= room ? short : undefined;
}

/** The links in the cut part of a card's text not already shown, within `max` characters (the newline before included). */
function linksSection(cut: readonly string[], shown: string, max: number): string {
  const seen = new Set([...shown.matchAll(URL)].map((m) => m[0]));
  const urls: string[] = [];
  for (const line of cut)
    for (const m of line.matchAll(URL))
      if (!seen.has(m[0])) {
        seen.add(m[0]);
        urls.push(m[0]);
      }
  const head = "\nLinks in the rest:";
  if (urls.length === 0 || head.length + 16 > max) return "";
  let out = head;
  for (let i = 0; i < urls.length; i++) {
    const left = urls.length - i - 1;
    const tail = left > 0 ? `\n(+${left} more links)`.length : 0;
    const fit = fitUrl(urls[i] as string, max - out.length - 1 - tail);
    if (fit === undefined) {
      const more = `\n(+${left + 1} more links)`;
      return out === head ? (head.length + more.length <= max ? head + more : "") : out + more;
    }
    out += `\n${fit}`;
  }
  return out;
}

/** A card's text and images, whatever its shape; never throws. */
export function cardText(content: unknown, o: CardTextOptions = {}): CardText {
  const w = new Walk(o);
  try {
    const root = parseObj(content);
    if (root) {
      const c = unwrap(root);
      const header = isObj(c.header)
        ? c.header
        : isObj(pickLocale(c.i18n_header))
          ? (pickLocale(c.i18n_header) as Obj)
          : {};
      let title = w.text(c.title) ?? w.text(header.title) ?? "";
      const tags = (Array.isArray(header.text_tag_list) ? header.text_tag_list : [])
        .map((t) => (isObj(t) ? w.text(t.text) : undefined))
        .filter((t): t is string => t !== undefined);
      if (tags.length > 0) title = `${title} ${tags.map((t) => `[${t}]`).join(" ")}`;
      w.push(title.replace(/\s+/g, " "));
      w.push(w.text(header.subtitle));
      const body = isObj(c.body) ? c.body : undefined;
      const elements = [
        c.elements,
        body?.elements,
        pickLocale(c.i18n_elements),
        pickLocale(body?.i18n_elements),
      ].find((x) => Array.isArray(x) && x.length > 0);
      w.blocks(elements, 0);
      // A template card: its variables are all there is to read.
      const data = isObj(c.data) ? c.data : undefined;
      if (w.lines.length === 0 && c.type === "template" && isObj(data?.template_variable))
        for (const [k, v] of Object.entries(data.template_variable)) {
          const t = cell(v, (x) => w.text(x));
          if (t !== "") w.push(`${k}: ${t}`);
        }
    }
  } catch {
    // A shape nobody planned for: what was read so far.
  }
  const lines = defuse(w.lines.join("\n"))
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => l !== "");
  const body = capLines(lines, o.max ?? CARD_TEXT_MAX);
  const links = linksSection(body.cut, body.text, o.linksMax ?? CARD_LINKS_MAX);
  return { text: body.text + links, imageKeys: w.imageKeys };
}
