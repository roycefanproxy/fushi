// Genericity §6.1 (PR 1): no chat platform by name outside its adapter. Every file under src/ but
// src/adapters/lark/ is scanned, code and comments alike, for `lark` or `feishu` in any case. A hit fails
// unless the allowlist below names that file and that exact line, with its reason; an allowlist entry that
// no longer matches fails too, so the list only shrinks. Since PR 2 (adapters say what fits, read history
// exactly, add to core's detectors) it holds the module map's lines only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const ADAPTER = "src/adapters/lark/";
const WORD = /lark|feishu/i;

/** A file's line (trimmed) that may name the platform, and why. */
interface Allowed {
  file: string;
  line: string;
  why: string;
}

const ALLOWED: readonly Allowed[] = [
  {
    file: "src/daemon/modules.ts",
    line: 'import { larkModule } from "../adapters/lark/index.ts";',
    why: "the built-in module map: the one file that imports the adapters by name",
  },
  {
    file: "src/daemon/modules.ts",
    line: "adapters: { lark: larkModule },",
    why: "the built-in module map",
  },
  {
    file: "src/daemon/modules.ts",
    line: 'defaultAdapter: "lark",',
    why: "the built-in module map: a config.yaml without `adapter:` runs on it, as before the key",
  },
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : [p];
  });
}

/** Every line under src/ outside the Lark adapter that names it: `file:line: text`. */
function hits(): Array<{ file: string; n: number; line: string }> {
  const out: Array<{ file: string; n: number; line: string }> = [];
  for (const abs of files(SRC)) {
    const file = relative(ROOT, abs).split("\\").join("/");
    if (file.startsWith(ADAPTER)) continue;
    readFileSync(abs, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (WORD.test(text) || WORD.test(file)) out.push({ file, n: i + 1, line: text.trim() });
      });
  }
  return out;
}

const allowed = (h: { file: string; line: string }) =>
  ALLOWED.some((a) => a.file === h.file && a.line === h.line);

describe("no Lark in core (genericity §6.1)", () => {
  it("nothing under src/ but the Lark adapter names it, but the allowlisted lines", () => {
    const found = hits();
    // The scan sees files: the adapter's own folder isn't all of src/.
    assert.ok(files(SRC).length > 100);
    const bad = found.filter((h) => !allowed(h)).map((h) => `${h.file}:${h.n}: ${h.line}`);
    assert.deepEqual(
      bad,
      [],
      "name the platform only in src/adapters/lark/ (or allowlist the line, with why)",
    );
  });

  it("allowlists the module map only", () => {
    assert.deepEqual([...new Set(ALLOWED.map((a) => a.file))], ["src/daemon/modules.ts"]);
  });

  it("every allowlist entry still matches a line and says why", () => {
    const found = hits();
    for (const a of ALLOWED) {
      assert.ok(a.why.length > 10, `${a.file}: say why "${a.line}" may name the platform`);
      assert.ok(
        found.some((h) => h.file === a.file && h.line === a.line),
        `${a.file}: the allowlisted line is gone; drop it from the list: ${a.line}`,
      );
    }
  });

  it("the scan catches a mention in code and in a comment, in any case", () => {
    for (const t of [
      "import { x } from '../adapters/lark/x.ts';",
      "// the Lark API",
      "FEISHU_APP_ID",
      "LARK_",
    ])
      assert.ok(WORD.test(t), t);
    assert.ok(!WORD.test("a clear remark about Slack"));
  });
});
