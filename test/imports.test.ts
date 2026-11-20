import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findCycles, importGraph, importSpecifiers } from "./support/imports.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "fushi-imports-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const show = (cycles: string[][]) => cycles.map((c) => c.join(" → ")).join("\n");

describe("imports in src/", () => {
  it("have no cycle, type-only imports included", () => {
    const { edges, unresolved } = importGraph(SRC);
    assert.deepEqual(unresolved, [], "relative imports the scanner could not resolve");
    // The scanner sees the real graph, not an empty one.
    assert.ok(edges.size > 50, `only ${edges.size} files found`);
    const total = [...edges.values()].reduce((n, t) => n + t.length, 0);
    assert.ok(total > edges.size, `only ${total} imports found`);
    const cycles = findCycles(edges);
    assert.equal(cycles.length, 0, `import cycles in src/:\n${show(cycles)}`);
  });
});

/** Agent SDK packages: none may be imported from the core (T20: only from its runtime under src/runtimes). */
const AGENT_SDKS = /^(?:@anthropic-ai\/claude-agent-sdk|@openai\/codex(?:-sdk)?|@cursor\/)/;

describe("the agent-runtime boundary (T20)", () => {
  it("no file in src/core imports an agent SDK or anything under src/runtimes", () => {
    const { edges } = importGraph(SRC);
    const core = [...edges.keys()].filter((f) => f.startsWith("core/"));
    assert.ok(core.length > 50, `only ${core.length} core files found`);
    const intoRuntimes = core.flatMap((f) =>
      (edges.get(f) ?? []).filter((t) => t.startsWith("runtimes/")).map((t) => `${f} → ${t}`),
    );
    assert.deepEqual(intoRuntimes, []);
    const sdk = core.flatMap((f) =>
      importSpecifiers(readFileSync(join(SRC, f), "utf8"))
        .filter((spec) => AGENT_SDKS.test(spec))
        .map((spec) => `${f}: ${spec}`),
    );
    assert.deepEqual(sdk, []);
    // The scanner would see one: the Claude runtime does import the SDK.
    const runtime = [...edges.keys()].filter((f) => f.startsWith("runtimes/claude/"));
    assert.ok(
      runtime.some((f) =>
        importSpecifiers(readFileSync(join(SRC, f), "utf8")).some((x) => AGENT_SDKS.test(x)),
      ),
    );
  });
});

describe("import scanner", () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("finds every kind of import and re-export", () => {
    const src = [
      'import a from "./a.ts";',
      'import type { B } from "./b.ts";',
      'import c, { type D, e } from "./c.ts";',
      'import * as f from "./f.ts";',
      'import "./side.ts";',
      'export { g } from "./g.ts";',
      'export type { H } from "./h.ts";',
      'export * from "./i.ts";',
      'export * as j from "./j.ts";',
      'type K = typeof import("./k.ts");',
      'const l = await import("./l.ts");',
      "import {",
      "  m,",
      "  type N,",
      '} from "./m.ts";',
      "export const notAnImport = 1;",
      "export { a };",
    ].join("\n");
    assert.deepEqual(importSpecifiers(src), [
      "./a.ts",
      "./b.ts",
      "./c.ts",
      "./f.ts",
      "./side.ts",
      "./g.ts",
      "./h.ts",
      "./i.ts",
      "./j.ts",
      "./k.ts",
      "./l.ts",
      "./m.ts",
    ]);
  });

  it("ignores imports inside comments, strings, templates and regexes", () => {
    const src = [
      '// import x from "./comment.ts";',
      '/* import y from "./block.ts"; */',
      "const s = 'import z from \"./string.ts\"';",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own template literal
      'const t = `import w from "./template.ts" ${"x"}`;',
      'const r = /["\'`]import v from "\\.\\/regex.ts"/u;',
      "const o = { import: 1 }; o.import;",
      'import real from "./real.ts";',
    ].join("\n");
    assert.deepEqual(importSpecifiers(src), ["./real.ts"]);
  });

  it("fails on a cycle of type-only imports, printing its path", () => {
    const dir = fixture({
      "a.ts": 'import type { B } from "./sub/b.ts";\nexport type A = B[];\n',
      "sub/b.ts": 'import { c } from "./c.ts";\nexport type B = typeof c;\n',
      "sub/c.ts": 'export type { A } from "../a.ts";\nexport const c = 1;\n',
      "d.ts": 'import { c } from "./sub/c.ts";\nexport const d = c;\n',
    });
    dirs.push(dir);
    const { edges, unresolved } = importGraph(dir);
    assert.deepEqual(unresolved, []);
    const cycles = findCycles(edges);
    assert.deepEqual(cycles, [["a.ts", "sub/b.ts", "sub/c.ts", "a.ts"]]);
    assert.throws(
      () => assert.equal(cycles.length, 0, `import cycles:\n${show(cycles)}`),
      /a\.ts → sub\/b\.ts → sub\/c\.ts → a\.ts/,
    );
  });

  it("finds a file importing itself and separate cycles apart", () => {
    const dir = fixture({
      "self.ts": 'export * from "./self.ts";\n',
      "x.ts": 'import "./y.ts";\n',
      "y.ts": 'import "./x.ts";\n',
      "z.ts": 'import "./x.ts";\n',
    });
    dirs.push(dir);
    const cycles = findCycles(importGraph(dir).edges);
    assert.deepEqual(
      cycles.map((c) => c.join(" → ")).sort(),
      ["self.ts → self.ts", "x.ts → y.ts → x.ts"].sort(),
    );
  });

  it("finds none in an acyclic graph", () => {
    const dir = fixture({
      "a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
      "b.ts": 'import type { C } from "./c.ts";\nexport const b: C = 1;\n',
      "c.ts": "export type C = number;\n",
    });
    dirs.push(dir);
    assert.deepEqual(findCycles(importGraph(dir).edges), []);
  });

  it("reports a relative import it cannot resolve", () => {
    const dir = fixture({ "a.ts": 'import { b } from "./missing.ts";\n' });
    dirs.push(dir);
    assert.deepEqual(importGraph(dir).unresolved, ["a.ts: ./missing.ts"]);
  });
});
