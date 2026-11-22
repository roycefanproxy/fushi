// Every relative link in the docs resolves (genericity plan §5.3, PR 16): the root's markdown files and
// every markdown file under docs/ (the gitignored docs/internal/ left out). A link to a file or folder must
// exist; a `#anchor` into a markdown file must name one of its headings (GitHub's slugs) or an explicit
// `<a id>`, and one into an HTML file an `id` in it. Links in code blocks and code spans aren't links.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SKIP = new Set([join(ROOT, "docs", "internal")]);

function markdownFiles(): string[] {
  const out = readdirSync(ROOT)
    .filter((f) => f.endsWith(".md"))
    .map((f) => join(ROOT, f));
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (SKIP.has(p)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".md")) out.push(p);
    }
  };
  walk(join(ROOT, "docs"));
  return out.sort();
}

/** The text with fenced code blocks blanked out (line numbers kept) and, unless `spans`, code spans removed. */
function proseLines(text: string, o: { spans?: boolean } = {}): string[] {
  let fence: string | undefined;
  return text.split("\n").map((line) => {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== undefined) {
      if (m?.[1] && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1])
        fence = undefined;
      return "";
    }
    if (m?.[1]) {
      fence = m[1];
      return "";
    }
    return o.spans ? line : line.replace(/(`+)(?:(?!\1).)+?\1/g, "");
  });
}

/** Inline links, images, reference definitions and `href`s: `[line, target]`. */
function linksIn(text: string): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  proseLines(text).forEach((line, i) => {
    for (const m of line.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
      if (m[1]) out.push([i + 1, m[1]]);
    const def = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/.exec(line);
    if (def?.[1]) out.push([i + 1, def[1]]);
    for (const m of line.matchAll(/\bhref="([^"]+)"/g)) if (m[1]) out.push([i + 1, m[1]]);
  });
  return out;
}

/** GitHub's anchor for a heading: its text lower-cased, punctuation dropped, each space a dash. */
function slug(heading: string): string {
  return heading
    .replace(/<[^>]+>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/ /g, "-");
}

/** The anchors a markdown file has: its headings' slugs (repeats numbered as GitHub does) and `<a id>`s. */
function markdownAnchors(text: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of proseLines(text, { spans: true })) {
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h?.[1] !== undefined) {
      const base = slug(h[1]);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      anchors.add(n === 0 ? base : `${base}-${n}`);
    }
    for (const m of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) if (m[1]) anchors.add(m[1]);
  }
  // Anchors in fenced blocks don't count, but `<a id>` lines in raw HTML do: read those from the raw text too.
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) if (m[1]) anchors.add(m[1]);
  return anchors;
}

const anchorCache = new Map<string, Set<string>>();
function anchorsOf(file: string): Set<string> | undefined {
  const cached = anchorCache.get(file);
  if (cached) return cached;
  let anchors: Set<string> | undefined;
  if (file.endsWith(".md")) anchors = markdownAnchors(readFileSync(file, "utf8"));
  else if (file.endsWith(".html"))
    anchors = new Set(
      [...readFileSync(file, "utf8").matchAll(/\b(?:id|name)="([^"]+)"/g)].map((m) => m[1] ?? ""),
    );
  if (anchors) anchorCache.set(file, anchors);
  return anchors;
}

/** Why a link from `from` doesn't resolve, or undefined when it does (or isn't a relative link). */
function problem(from: string, target: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return undefined;
  const hash = target.indexOf("#");
  const path = decodeURIComponent((hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, ""));
  const anchor = hash < 0 ? undefined : decodeURIComponent(target.slice(hash + 1));
  const file = path === "" ? from : path.startsWith("/") ? join(ROOT, path) : resolve(dirname(from), path);
  if (!file.startsWith(ROOT)) return "leaves the repo";
  if (!existsSync(file)) return "no such file";
  if (anchor === undefined || anchor === "" || statSync(file).isDirectory()) return undefined;
  const anchors = anchorsOf(file);
  if (anchors && !anchors.has(anchor)) return `no #${anchor} in ${relative(ROOT, file)}`;
  return undefined;
}

describe("docs links", () => {
  const files = markdownFiles();

  it("finds the docs", () => {
    assert.ok(files.includes(join(ROOT, "README.md")));
    assert.ok(files.some((f) => f.startsWith(join(ROOT, "docs", "m0", "walkthroughs"))));
  });

  it("every relative link resolves, anchors included", () => {
    const broken: string[] = [];
    for (const file of files)
      for (const [line, target] of linksIn(readFileSync(file, "utf8"))) {
        const why = problem(file, target);
        if (why) broken.push(`${relative(ROOT, file)}:${line}: ${target} (${why})`);
      }
    assert.deepEqual(broken, []);
  });

  it("reads links, code and anchors as GitHub renders them", () => {
    assert.deepEqual(linksIn("[a](b.md) `[c](d.md)` ![i](img.png)\n```\n[e](f.md)\n```\n[g]: h.md"), [
      [1, "b.md"],
      [1, "img.png"],
      [5, "h.md"],
    ]);
    assert.equal(
      slug("Config file versions and `fushi config migrate`"),
      "config-file-versions-and-fushi-config-migrate",
    );
    assert.equal(slug("Host kinds (the network floor)"), "host-kinds-the-network-floor");
    assert.equal(slug("4c. Enum arguments that take aliases"), "4c-enum-arguments-that-take-aliases");
    assert.deepEqual([...markdownAnchors("# A\n## A\n```\n# B\n```\n")], ["a", "a-1"]);
  });
});
