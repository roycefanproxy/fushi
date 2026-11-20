// Genericity §6.1 (PR 1): no chat platform by name outside its adapter. Every file under src/ but
// src/adapters/lark/ is scanned, code and comments alike, for `lark` or `feishu` in any case. A hit fails
// unless the allowlist below names that file and that exact line, with its reason; an allowlist entry that
// no longer matches fails too, so the list only shrinks. PR 2 (adapters say what fits, read history exactly,
// add to core's detectors) empties it but for the module map.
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

const PR2 = "PR 2 moves this platform limit behind the adapter contract (genericity §3.1)";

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
  {
    file: "src/core/replychecks/checks.ts",
    line: "/** Four leading spaces or a tab before text: Lark markdown shows the line as code. */",
    why: `L7: ${PR2} (the adapter adds code lines to core's detector)`,
  },
  {
    file: "src/core/replychecks/checks.ts",
    line: "* The first line (1-based) that Lark markdown shows as code, if any: a fence (``` or ~~~), at the line's",
    why: `L7: ${PR2}`,
  },
  {
    file: "src/core/replychecks/fields.ts",
    line: "* characters) and the rendered card under Lark's 30 KB, even when every character is escaped or CJK. A card",
    why: `L8: ${PR2} (\`fits\`)`,
  },
  {
    file: "src/core/commands/index.ts",
    line: "/** Rows on one summary card (Lark refuses a card over 30 KB); a longer list goes as several cards. */",
    why: `L9: ${PR2} (the setup list splits until each part fits)`,
  },
  {
    file: "src/core/commands/parse.ts",
    line: "// A mention's stand-in while a command is parsed: one word of private-use characters nobody types (the Lark",
    why: `L10: ${PR2} (a contract MUST, M7)`,
  },
  {
    file: "src/core/adapter/chatlog.ts",
    line: "// Lark's window is in whole seconds: read a few more and cut at the anchor's millisecond.",
    why: `L11: ${PR2} (an exact \`readHistory\`)`,
  },
  {
    file: "src/core/replychecks/links.ts",
    line: "// carry data out in its query string or fragment to whoever serves the preview. The Lark send API has no",
    why: `L13: ${PR2} (the adapter adds links to core's finder)`,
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
