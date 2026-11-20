// SVG that `send_image` takes (safeguards §2.8): a session writes a chart as SVG text (in its scratch folder,
// or inline in the call) and fushid renders it to PNG with resvg in the image tool's sandbox
// (./imagetool.ts `platformSvgTool`); the PNG then takes the same path as any PNG the session made.
//
// Before anything renders it, fushid's own reader checks the text and refuses (never strips) whatever could
// reach outside the document or run something:
//   - a DOCTYPE, an entity declaration, a processing instruction other than the leading XML declaration (an
//     `<?xml-stylesheet?>` is a reference), a named entity other than XML's five;
//   - a root that isn't `<svg>`, an element in another namespace (a prefix other than `svg:`);
//   - `<script>`, `<foreignObject>`, the HTML embedding elements, and the animation elements (`<set>` and
//     `<animate>` can set an `href`);
//   - any `href` (`xlink:href`, or any prefix) that isn't a `#fragment` in this document: that covers
//     `<image>`, `<use>`, `<a>`, `<feImage>`, and every data URI;
//   - `url(…)` that isn't `url(#id)`, in any attribute, `style` or `<style>`; `@import` and `@font-face`;
//     a backslash in CSS (an escape could spell `url` another way);
//   - an `on…` event attribute, `xml:base`;
//   - a `<style>` is judged once, on its whole text (its text and CDATA pieces joined, as the renderer joins
//     them), and an XML comment or an element inside one is refused, so no keyword is split across pieces;
//   - a root `width` or `height` that isn't plain px (read case-sensitively, as resvg reads them: a unit, a
//     percentage or a bad number would size the canvas, so it is refused, never replaced by the viewBox);
//   - past the CPU caps: elements, attributes per element, filter primitives, and the filter values whose
//     cost grows with them.
// Character references are decoded before a value is judged, so `&#104;ttp:` is still a URL. The checks are
// fushid's: resvg doesn't fetch over the network and runs with no network, and its sandbox reads only its
// call folder and the system's files, so a reference that got past would still read nothing private.
// Pure.

/** An SVG's text, at most (inline or in a file). */
export const SEND_IMAGE_SVG_MAX_BYTES = 2 * 1024 * 1024;
/** SVG renders at this zoom, so an 800-wide chart becomes 1600 px. */
export const SVG_ZOOM = 2;
/** Elements an SVG may nest, at most, and hold in all; attributes one element may have. */
const MAX_DEPTH = 64;
export const SVG_MAX_ELEMENTS = 20_000;
export const SVG_MAX_ATTRIBUTES = 64;
/** Filter primitives (`<fe…>`) in all, at most: each one is a full-size pass over the image. */
export const SVG_MAX_FILTER_PRIMITIVES = 32;
/**
 * Bounds on the filter attributes whose cost grows with their value (resvg's time, not its memory): each
 * number in them at most this. `numOctaves` (feTurbulence), `radius` (feMorphology), `stdDeviation`
 * (feGaussianBlur, feDropShadow), `order` (feConvolveMatrix).
 */
const FILTER_BOUNDS: Readonly<Record<string, number>> = {
  numoctaves: 8,
  radius: 50,
  stddeviation: 100,
  order: 5,
};
/** A root `width` or `height`, at most, in px (the render is capped far below; this keeps the arithmetic sane). */
const MAX_LENGTH = 100_000;

export type SvgCheck = { ok: true; width: number; height: number } | { ok: false; reason: string };

/** A number as SVG writes one (no hex, no `Infinity`, no blank), or undefined. */
function strictNumber(v: string): number | undefined {
  if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Elements that run code, embed another document, or animate (and so can change an `href`). */
const REFUSED_ELEMENTS: Readonly<Record<string, string>> = {
  script: "a <script>",
  foreignobject: "a <foreignObject>",
  iframe: "an <iframe>",
  embed: "an <embed>",
  object: "an <object>",
  audio: "an <audio>",
  video: "a <video>",
  canvas: "a <canvas>",
  handler: "a <handler>",
  listener: "a <listener>",
  set: "an animation (<set>)",
  animate: "an animation (<animate>)",
  animatemotion: "an animation (<animateMotion>)",
  animatetransform: "an animation (<animateTransform>)",
  animatecolor: "an animation (<animateColor>)",
  discard: "a <discard>",
};

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Text with its character and entity references decoded, or undefined for one XML doesn't define. */
function decode(text: string): string | undefined {
  let bad = false;
  const out = text.replace(/&([^;&\s]*);?/g, (all, ref: string) => {
    if (!all.endsWith(";")) {
      bad = true;
      return "";
    }
    if (ref.startsWith("#")) {
      const n = /^#x[0-9a-f]+$/i.test(ref)
        ? Number.parseInt(ref.slice(2), 16)
        : /^#[0-9]+$/.test(ref)
          ? Number.parseInt(ref.slice(1), 10)
          : Number.NaN;
      if (!Number.isFinite(n) || n < 1 || n > 0x10ffff) {
        bad = true;
        return "";
      }
      return String.fromCodePoint(n);
    }
    const v = NAMED[ref];
    if (v === undefined) bad = true;
    return v ?? "";
  });
  return bad ? undefined : out;
}

/**
 * Why a piece of CSS (a `style` value, a `<style>` element's whole text) is refused, or undefined. Judged as
 * written and again with its CSS comments taken out, so a comment can't split a keyword for a parser that
 * drops them first.
 */
function cssRefusal(css: string): string | undefined {
  for (const c of [css, css.replace(/\/\*[\s\S]*?\*\//g, "")]) {
    if (c.includes("\\")) return "a backslash in CSS (an escape)";
    const lower = c.toLowerCase();
    if (lower.includes("@import")) return "an @import";
    if (lower.includes("@font-face")) return "an @font-face";
    const url = urlRefusal(c);
    if (url) return url;
  }
  return undefined;
}

/** Why a value holding `url(…)` is refused: any `url()` that isn't `url(#id)`. */
function urlRefusal(value: string): string | undefined {
  const re = /url\s*\(/gi;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const rest = value.slice(m.index + m[0].length);
    if (!/^\s*(["']?)#[A-Za-z_][\w.:-]*\1\s*\)/.test(rest)) return "a url() that isn't url(#id)";
  }
  return undefined;
}

/**
 * A root `width` or `height`: absent (`null`), a positive length in px (a plain number or `px`), or
 * undefined for anything else (a percentage, another unit, a bad number): refused, since resvg would size
 * the image from it.
 */
function length(v: string | undefined): number | null | undefined {
  if (v === undefined) return null;
  const m = /^\s*(.*?)(px)?\s*$/.exec(v);
  const n = m ? strictNumber(m[1] as string) : undefined;
  return n !== undefined && n > 0 && n <= MAX_LENGTH ? n : undefined;
}

/**
 * Checks an SVG's text, and reads its size in user units from its root (`width` and `height` in px, else
 * the `viewBox`). Refuses, with the reason, anything in the module comment.
 */
export function checkSvg(input: string): SvgCheck {
  const no = (why: string): SvgCheck => ({ ok: false, reason: `the SVG has ${why}: it isn't rendered` });
  if (Buffer.byteLength(input, "utf8") > SEND_IMAGE_SVG_MAX_BYTES)
    return { ok: false, reason: `the SVG is over the ${SEND_IMAGE_SVG_MAX_BYTES / (1024 * 1024)} MB cap` };
  const text = input.replace(/^﻿/, "");
  if (/<!DOCTYPE/i.test(text)) return no("a DOCTYPE");
  if (/<!ENTITY/i.test(text)) return no("an entity declaration");
  const stack: string[] = [];
  let i = 0;
  let elements = 0;
  let root: Record<string, string> | undefined;
  let closedRoot = false;
  let first = true;
  let filters = 0;
  // A <style>'s whole text, its text and CDATA pieces joined as the renderer joins them: judged once, at
  // its end tag, so a keyword split across pieces is still seen.
  let css: string[] | undefined;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const chunk = lt === -1 ? text.slice(i) : text.slice(i, lt);
    if (chunk !== "") {
      if (stack.length === 0 && chunk.trim() !== "") return no("text outside its root element");
      const t = decode(chunk);
      if (t === undefined) return no("an entity XML doesn't define");
      css?.push(t);
    }
    if (lt === -1) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end === -1) return no("an unclosed comment");
      if (css) return no("a comment inside <style>");
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end === -1) return no("an unclosed CDATA section");
      if (stack.length === 0) return no("text outside its root element");
      css?.push(text.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end === -1) return no("an unclosed processing instruction");
      const pi = text.slice(lt + 2, end);
      if (!(first && text.slice(0, lt).trim() === "" && /^xml\s/.test(pi)))
        return no("a processing instruction");
      first = false;
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) return no("a markup declaration");
    first = false;
    if (text.startsWith("</", lt)) {
      const m = /^<\/([A-Za-z_][\w.:-]*)\s*>/.exec(text.slice(lt, lt + 300));
      if (!m) return no("a malformed end tag");
      const name = (m[1] as string).toLowerCase();
      if (stack.pop() !== localOf(name)) return no(`an end tag that doesn't match (</${m[1]}>)`);
      if (css && localOf(name) === "style") {
        const why = cssRefusal(css.join(""));
        if (why) return no(why);
        css = undefined;
      }
      if (stack.length === 0) closedRoot = true;
      i = lt + m[0].length;
      continue;
    }
    // A start tag: its name, its attributes, `>` or `/>`.
    const nm = /^<([A-Za-z_][\w.:-]*)/.exec(text.slice(lt, lt + 300));
    if (!nm) return no("a malformed tag");
    if (closedRoot) return no("an element after its root element");
    if (css) return no("an element inside <style>");
    const qname = nm[1] as string;
    const colon = qname.indexOf(":");
    if (colon !== -1 && qname.slice(0, colon).toLowerCase() !== "svg")
      return no(`an element from another namespace (<${qname}>)`);
    const name = localOf(qname.toLowerCase());
    if (stack.length === 0 && root !== undefined) return no("a second root element");
    if (stack.length === 0 && name !== "svg") return no(`a root other than <svg> (<${qname}>)`);
    const refused = REFUSED_ELEMENTS[name];
    if (refused) return no(refused);
    if (++elements > SVG_MAX_ELEMENTS) return no(`more than ${SVG_MAX_ELEMENTS} elements`);
    if (name.startsWith("fe") && ++filters > SVG_MAX_FILTER_PRIMITIVES)
      return no(`more than ${SVG_MAX_FILTER_PRIMITIVES} filter primitives`);
    let j = lt + nm[0].length;
    // By name as written (XML's names are case-sensitive: `viewbox` isn't `viewBox`), and judged lowercased.
    const attrs: Record<string, string> = {};
    let count = 0;
    let selfClosing = false;
    for (;;) {
      const ws = /^\s*/.exec(text.slice(j, j + 1000))?.[0].length ?? 0;
      j += ws;
      if (text.startsWith("/>", j)) {
        selfClosing = true;
        j += 2;
        break;
      }
      if (text.startsWith(">", j)) {
        j += 1;
        break;
      }
      if (ws === 0 && Object.keys(attrs).length > 0) return no("a malformed attribute");
      const am = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(text.slice(j, j + 300_000));
      if (!am) return no("a malformed attribute");
      if (++count > SVG_MAX_ATTRIBUTES)
        return no(`more than ${SVG_MAX_ATTRIBUTES} attributes on one element`);
      const written = am[1] as string;
      const aname = written.toLowerCase();
      const raw = am[3] ?? am[4] ?? "";
      const value = decode(raw);
      if (value === undefined) return no("an entity XML doesn't define");
      if (Object.hasOwn(attrs, written)) return no(`a repeated attribute (${written})`);
      attrs[written] = value;
      const why =
        attributeRefusal(aname, value) ?? (name.startsWith("fe") ? boundRefusal(aname, value) : undefined);
      if (why) return no(why);
      j += am[0].length;
    }
    if (stack.length === 0) root = attrs;
    if (!selfClosing) {
      if (stack.length >= MAX_DEPTH) return no(`elements nested more than ${MAX_DEPTH} deep`);
      stack.push(name);
      if (name === "style") css = [];
    } else if (stack.length === 0) closedRoot = true;
    i = j;
  }
  if (!root) return { ok: false, reason: "not an SVG: no <svg> root element" };
  if (stack.length > 0) return no(`an unclosed <${stack.at(-1)}>`);
  // The size as resvg reads it: `width` and `height` exactly so named, each absent or in px (anything else
  // is refused, never replaced: resvg would size the image from it), the missing one from the viewBox.
  const w = length(root.width);
  const h = length(root.height);
  if (w === undefined || h === undefined)
    return no(
      "a width or height that isn't in px (give a viewBox, and width and height as plain numbers or none)",
    );
  if (w !== null && h !== null) return { ok: true, width: w, height: h };
  const vb =
    root.viewBox === undefined
      ? []
      : root.viewBox
          .trim()
          .split(/\s*,\s*|\s+/)
          .map(strictNumber);
  const [vw, vh] = [vb[2], vb[3]];
  if (
    vb.length !== 4 ||
    vb.some((n) => n === undefined) ||
    !vw ||
    !vh ||
    vw <= 0 ||
    vh <= 0 ||
    vw > MAX_LENGTH ||
    vh > MAX_LENGTH
  )
    return {
      ok: false,
      reason:
        "the SVG's size can't be read: give its root a viewBox (viewBox=\"0 0 800 400\"), or width and height in px",
    };
  if (w !== null) return { ok: true, width: w, height: (w * vh) / vw };
  if (h !== null) return { ok: true, width: (h * vw) / vh, height: h };
  return { ok: true, width: vw, height: vh };
}

/** The name after any prefix. */
function localOf(name: string): string {
  const c = name.indexOf(":");
  return c === -1 ? name : name.slice(c + 1);
}

/** Why one attribute (lowercased name, decoded value) is refused, or undefined. */
function attributeRefusal(name: string, value: string): string | undefined {
  const local = localOf(name);
  // Namespace declarations name a namespace; nothing is fetched from them.
  if (name === "xmlns" || name.startsWith("xmlns:")) return undefined;
  if (local === "href") {
    return /^\s*#[A-Za-z_][\w.:-]*\s*$/.test(value)
      ? undefined
      : "a link or reference that isn't #fragment (href)";
  }
  if (local.startsWith("on")) return `an event attribute (${name})`;
  if (name === "xml:base") return "an xml:base";
  if (local === "style") return cssRefusal(value);
  return urlRefusal(value);
}

/** Why a filter primitive's attribute is refused: a number past its bound (FILTER_BOUNDS), or not a number. */
function boundRefusal(name: string, value: string): string | undefined {
  const bound = FILTER_BOUNDS[name];
  if (bound === undefined) return undefined;
  const parts = value.trim().split(/\s*,\s*|\s+/);
  if (
    parts.length > 2 ||
    parts.some((p) => {
      const n = strictNumber(p);
      return n === undefined || n < 0 || n > bound;
    })
  )
    return `a filter ${name} past ${bound}`;
  return undefined;
}

/**
 * The size resvg is asked for, both edges (resvg fits the image in that box): SVG_ZOOM of the SVG's own,
 * less where the edge or pixel caps need it. Undefined when even 1 px is too much or too little.
 */
export function svgRenderSize(
  size: { width: number; height: number },
  maxEdge: number,
  maxPixels: number,
): { width: number; height: number } | undefined {
  const zoom = Math.min(
    SVG_ZOOM,
    maxEdge / Math.max(size.width, size.height),
    Math.sqrt(maxPixels / (size.width * size.height)),
  );
  const w = Math.floor(size.width * zoom);
  const h = Math.floor(size.height * zoom);
  return w >= 1 && h >= 1 ? { width: w, height: h } : undefined;
}
