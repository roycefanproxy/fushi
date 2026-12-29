// Affected-test selector (tools/test-affected.ts, `pnpm test:affected`): import scanning, git diffing
// (committed, staged, unstaged, untracked, `--base`), direct/transitive import selection, non-TS data-file
// heuristic, run-all triggers and safety fallbacks, `--list`, and end-to-end execution through `pnpm test:files`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";
import {
  findAffectedTests,
  importSpecifiers,
  isRunAllTrigger,
  parseArgs,
  REPO_WIDE_GUARDS,
  UsageError,
} from "../tools/test-affected.ts";
import { git } from "./support/gitrepo.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TOOL = resolve(REPO_ROOT, "tools", "test-affected.ts");

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** Creates a temp git repo on `main` (with `origin/main` pointing to the same commit) and a realistic graph. */
async function makeFixtureRepo(opts: { withOriginMain?: boolean } = {}): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-test-affected-")));
  await git(["init", "-q", "-b", "main", dir]);

  writeFile(
    dir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        private: true,
        type: "module",
        scripts: {
          "test:files": "sh -c 'node --test \"$@\"' test:files",
        },
      },
      null,
      2,
    ),
  );

  // Source graph:
  //   src/a.ts <- src/b.ts <- src/c.ts -> (dynamic) src/d.ts
  //   src/folder/index.ts (imported via folder specifier "../src/folder")
  //   src/unrelated.ts
  writeFile(dir, "src/a.ts", 'export const A = "a";\n');
  writeFile(dir, "src/b.ts", 'import { A } from "./a.ts";\nexport const B = A + "b";\n');
  writeFile(
    dir,
    "src/c.ts",
    'export { B } from "./b.ts";\nexport async function loadD() { return (await import("./d.ts")).D; }\n',
  );
  writeFile(dir, "src/d.ts", 'export const D = "d";\n');
  writeFile(dir, "src/folder/index.ts", 'export const FOLDER = "folder";\n');
  writeFile(dir, "src/unrelated.ts", 'export const UNRELATED = "u";\n');

  // Support helpers under test/support/
  writeFile(dir, "test/support/helper.ts", 'export const HELPER = "helper";\n');
  writeFile(
    dir,
    "test/support/golden.ts",
    [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'export const GOLDEN_ROOT = join(import.meta.dirname, "..", "..", "test/golden");',
      'export const readGolden = (name: string) => readFileSync(join(GOLDEN_ROOT, name), "utf8");',
    ].join("\n"),
  );

  // Non-TS data files (goldens + docs + unreferenced file)
  writeFile(dir, "test/golden/case.json", '{"ok":true}\n');
  writeFile(dir, "test/golden/sub/nested.json", '{"nested":true}\n');
  writeFile(dir, "docs/guide.md", "# Guide\n");
  writeFile(dir, "docs/sub/page.md", "# Page\n");
  writeFile(dir, "notes/orphan.txt", "nothing reads this\n");

  // Tests
  writeFile(
    dir,
    "test/direct.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { A } from "../src/a.ts";',
      'it("direct", () => assert.equal(A, "a"));',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/transitive.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { B, loadD } from "../src/c.ts";',
      'it("transitive", async () => { assert.equal(B, "ab"); assert.equal(await loadD(), "d"); });',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/folder.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { FOLDER } from "../src/folder";',
      'it("folder", () => assert.equal(FOLDER, "folder"));',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/helper-user.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { HELPER } from "./support/helper.ts";',
      'it("helper", () => assert.equal(HELPER, "helper"));',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/golden-check.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { readGolden } from "./support/golden.ts";',
      'it("golden", () => assert.ok(readGolden("case.json").includes("ok")));',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/docs-check.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { it } from "node:test";',
      'const ROOT = join(import.meta.dirname, "..");',
      'it("docs", () => assert.ok(readFileSync(join(ROOT, "docs", "guide.md"), "utf8").includes("Guide")));',
    ].join("\n"),
  );
  writeFile(
    dir,
    "test/unrelated.test.ts",
    [
      "// Comment mentioning docs/other.md should not false-match single-segment docs folder.",
      'import assert from "node:assert/strict";',
      'import { it } from "node:test";',
      'import { UNRELATED } from "../src/unrelated.ts";',
      'it("unrelated", () => assert.equal(UNRELATED, "u"));',
    ].join("\n"),
  );

  await git(["-C", dir, "add", "."]);
  await git(["-C", dir, "commit", "-qm", "initial"]);
  if (opts.withOriginMain !== false) {
    await git(["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  }
  await git(["-C", dir, "checkout", "-qb", "feat/work"]);
  return dir;
}

const ALL_TESTS = [
  "test/direct.test.ts",
  "test/docs-check.test.ts",
  "test/folder.test.ts",
  "test/golden-check.test.ts",
  "test/helper-user.test.ts",
  "test/transitive.test.ts",
  "test/unrelated.test.ts",
];

async function runCli(cwd: string, args: readonly string[]) {
  return spawnProcess([process.execPath, TOOL, ...args], {
    env: { kind: "ownerMinusSecrets", never: [/^NODE_TEST_CONTEXT$/] },
    secrets: new Map(),
    cwd,
    timeoutMs: 30_000,
    capture: { bytes: 4 * 1024 * 1024 },
  });
}

describe("importSpecifiers", () => {
  it("extracts static, re-export, side-effect, and dynamic relative specifiers while ignoring noise", () => {
    const src = `
      // import "./in-line-comment.ts";
      /* export { x } from "./in-block-comment.ts"; */
      import a from "./default.ts";
      import { b, c as d } from "./named.ts";
      import type { T } from "./types.ts";
      import * as ns from "../ns.ts";
      import def, { e } from "./combo.ts";
      import "./side-effect.ts";
      export { b } from "./reexport.ts";
      export * from "./star.ts";
      export * as sub from "./star-as.ts";
      export type { T } from "./reexport-type.ts";
      const d1 = import("./dyn-single.ts");
      const d2 = await import('./dyn-await.ts');
      const d3 = import(\`./dyn-tpl.ts\`);
      const d4 = import(\`./dyn-interp-\${a}.ts\`);
      const s = "import './in-string.ts'";
      const re = /import\\("./in-regex.ts"\\)/g;
      const method = loader.import("./property-call.ts");
    `;
    assert.deepEqual(importSpecifiers(src), [
      "./default.ts",
      "./named.ts",
      "./types.ts",
      "../ns.ts",
      "./combo.ts",
      "./side-effect.ts",
      "./reexport.ts",
      "./star.ts",
      "./star-as.ts",
      "./reexport-type.ts",
      "./dyn-single.ts",
      "./dyn-await.ts",
      "./dyn-tpl.ts",
    ]);
  });
});

describe("parseArgs & isRunAllTrigger", () => {
  it("parses --list, --base, and rejects unknown flags", () => {
    assert.deepEqual(parseArgs([]), { list: false, help: false });
    assert.deepEqual(parseArgs(["--", "--list", "--base", "main"]), {
      list: true,
      help: false,
      base: "main",
    });
    assert.deepEqual(parseArgs(["--base=HEAD~2"]), { list: false, help: false, base: "HEAD~2" });
    assert.throws(() => parseArgs(["--base"]), UsageError);
    assert.throws(() => parseArgs(["--unknown"]), UsageError);
  });

  it("recognizes every global run-all trigger", () => {
    for (const f of [
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "tsconfig.build.json",
      ".node-version",
      ".nvmrc",
      "biome.json",
      "biome.jsonc",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yaml",
      "tools/test-affected.ts",
    ]) {
      assert.equal(isRunAllTrigger(f), true, f);
    }
    for (const f of ["src/index.ts", "test/a.test.ts", "tools/gen-protocol.ts", "docs/README.md"]) {
      assert.equal(isRunAllTrigger(f), false, f);
    }
  });
});

describe("test:affected selection", { concurrency: 4 }, () => {
  it("selects direct and transitive dependent tests for a src change, and nothing else", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "src/a.ts", 'export const A = "a2";\n');
    await git(["-C", dir, "add", "src/a.ts"]);
    await git(["-C", dir, "commit", "-qm", "change src/a"]);

    const res = await findAffectedTests(dir);
    assert.equal(res.runAllReason, undefined);
    assert.deepEqual(
      res.selected.map((s) => s.file),
      ["test/direct.test.ts", "test/transitive.test.ts"],
    );
    assert.equal(res.selected[0]?.reason, "imports src/a.ts");
    assert.equal(res.selected[1]?.reason, "imports src/a.ts via src/c.ts -> src/b.ts");
  });

  it("follows dynamic await import and folder index.ts imports", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "src/d.ts", 'export const D = "d2";\n');
    const dynRes = await findAffectedTests(dir);
    assert.deepEqual(
      dynRes.selected.map((s) => s.file),
      ["test/transitive.test.ts"],
    );

    await git(["-C", dir, "checkout", "--", "src/d.ts"]);
    writeFile(dir, "src/folder/index.ts", 'export const FOLDER = "folder2";\n');
    const idxRes = await findAffectedTests(dir);
    assert.deepEqual(
      idxRes.selected.map((s) => s.file),
      ["test/folder.test.ts"],
    );
  });

  it("selects a changed test file itself and nothing else", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "test/unrelated.test.ts", `${'import assert from "node:assert/strict";\n'}// edit\n`);

    const res = await findAffectedTests(dir);
    assert.deepEqual(res.selected, [{ file: "test/unrelated.test.ts", reason: "changed" }]);
  });

  it("selects tests importing a changed test/support helper and nothing else", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "test/support/helper.ts", 'export const HELPER = "helper2";\n');
    await git(["-C", dir, "add", "test/support/helper.ts"]);

    const res = await findAffectedTests(dir);
    assert.deepEqual(res.selected, [
      { file: "test/helper-user.test.ts", reason: "imports test/support/helper.ts" },
    ]);
  });

  it("selects tests referencing a changed golden or doc data file, including nested files via helpers/ancestors", async () => {
    const dir = await makeFixtureRepo();

    // Direct basename match (reason has no `via` helper hop)
    writeFile(dir, "test/golden/case.json", '{"ok":false}\n');
    const g1 = await findAffectedTests(dir);
    assert.deepEqual(
      g1.selected.map((s) => s.file),
      ["test/golden-check.test.ts"],
    );
    assert.equal(g1.selected[0]?.reason, "mentions test/golden/case.json");

    // Nested golden whose basename isn't in the test, matched via ancestor `test/golden` in test/support/golden.ts
    await git(["-C", dir, "checkout", "--", "test/golden/case.json"]);
    writeFile(dir, "test/golden/sub/nested.json", '{"nested":false}\n');
    const g2 = await findAffectedTests(dir);
    assert.deepEqual(
      g2.selected.map((s) => s.file),
      ["test/golden-check.test.ts"],
    );
    assert.equal(g2.selected[0]?.reason, "mentions test/golden/sub/nested.json via test/support/golden.ts");

    // Direct doc file and nested doc file under docs/
    await git(["-C", dir, "checkout", "--", "test/golden/sub/nested.json"]);
    writeFile(dir, "docs/guide.md", "# Guide updated\n");
    const d1 = await findAffectedTests(dir);
    assert.deepEqual(
      d1.selected.map((s) => s.file),
      ["test/docs-check.test.ts"],
    );

    await git(["-C", dir, "checkout", "--", "docs/guide.md"]);
    writeFile(dir, "docs/sub/page.md", "# Page updated\n");
    const d2 = await findAffectedTests(dir);
    assert.deepEqual(
      d2.selected.map((s) => s.file),
      ["test/docs-check.test.ts"],
    );
  });

  it("selects everything with a reason when package.json changes", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "package.json", '{"name":"fixture","version":"0.0.1"}\n');

    const res = await findAffectedTests(dir);
    assert.equal(res.runAllReason, "changed package.json");
    assert.deepEqual(
      res.selected.map((s) => s.file),
      ALL_TESTS,
    );

    const cli = await runCli(dir, ["--list"]);
    assert.equal(cli.exitCode, 0, cli.stderr.text);
    assert.match(cli.stdout.text, /all 7 test files selected \(changed package\.json\)/);
  });

  it("respects --base override and falls back from origin/main to main", async () => {
    const dir = await makeFixtureRepo({ withOriginMain: false });
    writeFile(dir, "src/unrelated.ts", 'export const UNRELATED = "u2";\n');
    await git(["-C", dir, "add", "src/unrelated.ts"]);
    await git(["-C", dir, "commit", "-qm", "c1"]);

    writeFile(dir, "test/support/helper.ts", 'export const HELPER = "h2";\n');
    await git(["-C", dir, "add", "test/support/helper.ts"]);
    await git(["-C", dir, "commit", "-qm", "c2"]);

    // Default base falls back to `main` (includes both c1 and c2)
    const fromMain = await findAffectedTests(dir);
    assert.equal(fromMain.baseRef, "main");
    assert.deepEqual(
      fromMain.selected.map((s) => s.file),
      ["test/helper-user.test.ts", "test/unrelated.test.ts"],
    );

    // Explicit --base HEAD~1 narrows to c2 only (API and CLI)
    const fromPrev = await findAffectedTests(dir, { base: "HEAD~1" });
    assert.equal(fromPrev.baseRef, "HEAD~1");
    assert.deepEqual(
      fromPrev.selected.map((s) => s.file),
      ["test/helper-user.test.ts"],
    );
    const cli = await runCli(dir, ["--list", "--base", "HEAD~1"]);
    assert.equal(cli.exitCode, 0, cli.stderr.text);
    assert.equal(cli.stdout.text.trim(), "test/helper-user.test.ts  imports test/support/helper.ts");

    await assert.rejects(() => findAffectedTests(dir, { base: "no-such-ref" }), UsageError);
  });

  it("counts untracked test and data files", async () => {
    const dir = await makeFixtureRepo();
    writeFile(dir, "test/new-untracked.test.ts", 'import { it } from "node:test";\nit("new", () => {});\n');
    writeFile(dir, "docs/brand-new.md", "# New\n");

    const res = await findAffectedTests(dir);
    assert.deepEqual(
      res.selected.map((s) => s.file),
      ["test/docs-check.test.ts", "test/new-untracked.test.ts"],
    );
    assert.equal(res.selected[1]?.reason, "changed");
  });

  it("still selects importers when a source file is deleted, and ignores deleted test files", async () => {
    const dir = await makeFixtureRepo();
    rmSync(join(dir, "src/d.ts"));
    rmSync(join(dir, "test/unrelated.test.ts"));

    const res = await findAffectedTests(dir);
    assert.deepEqual(
      res.selected.map((s) => s.file),
      ["test/transitive.test.ts"],
    );
  });

  it("falls back to running all tests when git history is unavailable", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-test-affected-nogit-")));
    writeFile(dir, "test/only.test.ts", 'import { it } from "node:test";\nit("ok", () => {});\n');

    const res = await findAffectedTests(dir);
    assert.ok(res.runAllReason);
    assert.deepEqual(
      res.selected.map((s) => s.file),
      ["test/only.test.ts"],
    );
  });

  it("exits 0 with a message when no tests are affected", async () => {
    const dir = await makeFixtureRepo();
    const clean = await runCli(dir, []);
    assert.equal(clean.exitCode, 0, clean.stderr.text);
    assert.match(clean.stdout.text, /no affected tests/);

    writeFile(dir, "notes/orphan.txt", "changed orphan\n");
    const orphan = await runCli(dir, []);
    assert.equal(orphan.exitCode, 0, orphan.stderr.text);
    assert.match(orphan.stdout.text, /no affected tests/);
  });

  it("supports --list without running tests, and runs only selected tests via pnpm test:files", async () => {
    const dir = await makeFixtureRepo();
    const marker = join(dir, ".direct-ran");

    // Make direct.test.ts write a marker, transitive.test.ts check B.endsWith("b"), and unrelated.test.ts fail.
    writeFile(
      dir,
      "test/direct.test.ts",
      [
        'import assert from "node:assert/strict";',
        'import { writeFileSync } from "node:fs";',
        'import { it } from "node:test";',
        'import { A } from "../src/a.ts";',
        `it("direct", () => { writeFileSync(${JSON.stringify(marker)}, "ran"); assert.equal(A, "a2"); });`,
      ].join("\n"),
    );
    writeFile(
      dir,
      "test/transitive.test.ts",
      [
        'import assert from "node:assert/strict";',
        'import { it } from "node:test";',
        'import { B } from "../src/c.ts";',
        'it("transitive", () => assert.ok(B.endsWith("b")));',
      ].join("\n"),
    );
    writeFile(
      dir,
      "test/unrelated.test.ts",
      'import { it } from "node:test";\nit("must not run", () => { throw new Error("should not run"); });\n',
    );
    await git(["-C", dir, "add", "."]);
    await git(["-C", dir, "commit", "-qm", "wire marker"]);
    await git(["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"]);

    // Change only src/a.ts (affects direct.test.ts and transitive.test.ts, NOT unrelated.test.ts)
    writeFile(dir, "src/a.ts", 'export const A = "a2";\n');

    // 1. --list prints reasons and does NOT run tests
    const listed = await runCli(dir, ["--list"]);
    assert.equal(listed.exitCode, 0, listed.stderr.text);
    assert.match(listed.stdout.text, /test\/direct\.test\.ts\s+imports src\/a\.ts/);
    assert.match(
      listed.stdout.text,
      /test\/transitive\.test\.ts\s+imports src\/a\.ts via src\/c\.ts -> src\/b\.ts/,
    );
    assert.doesNotMatch(listed.stdout.text, /unrelated\.test\.ts/);
    assert.equal(existsSync(marker), false, "--list must not execute tests");

    // 2. Without --list runs selected tests through pnpm test:files (passing, marker written, unrelated skipped)
    const ran = await runCli(dir, []);
    assert.equal(ran.exitCode, 0, `stdout:\n${ran.stdout.text}\nstderr:\n${ran.stderr.text}`);
    assert.equal(
      existsSync(marker),
      true,
      `selected test must have executed\nstdout:\n${ran.stdout.text}\nstderr:\n${ran.stderr.text}`,
    );
  });

  it("selects test/docs-links.test.ts for any changed *.md file anywhere, including root README.md and CLAUDE.md", async () => {
    const dir = await makeFixtureRepo();
    // Dynamically scans markdown files without naming README.md, CLAUDE.md, or nested folders.
    writeFile(dir, "test/docs-links.test.ts", 'import { it } from "node:test";\nit("links", () => {});\n');
    writeFile(dir, "README.md", "# Readme\n");
    writeFile(dir, "CLAUDE.md", "# Guide\n");
    writeFile(dir, "packs/example/NOTE.md", "# Note\n");
    await git(["-C", dir, "add", "."]);
    await git(["-C", dir, "commit", "-qm", "add docs-links and markdown files"]);
    await git(["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"]);

    for (const md of ["README.md", "CLAUDE.md", "packs/example/NOTE.md"]) {
      writeFile(dir, md, "# Updated\n");
      const res = await findAffectedTests(dir);
      assert.deepEqual(res.selected, [
        { file: "test/docs-links.test.ts", reason: `checks markdown links (${md})` },
      ]);
      await git(["-C", dir, "checkout", "--", md]);
    }

    // Non-markdown root file does NOT trigger test/docs-links.test.ts.
    writeFile(dir, "notes.txt", "plain text\n");
    const nonMd = await findAffectedTests(dir);
    assert.deepEqual(nonMd.selected, []);
  });

  it("always includes existing REPO_WIDE_GUARDS with reason 'repo-wide guard' whenever anything changed", async () => {
    // Sanity check against the real repo so a renamed/deleted guard fails loudly.
    assert.ok(REPO_WIDE_GUARDS.length >= 3);
    for (const guard of REPO_WIDE_GUARDS) {
      assert.equal(existsSync(join(REPO_ROOT, guard)), true, `missing guard in repo: ${guard}`);
    }

    const dir = await makeFixtureRepo();
    for (const guard of REPO_WIDE_GUARDS) {
      writeFile(dir, guard, 'import { it } from "node:test";\nit("guard", () => {});\n');
    }
    await git(["-C", dir, "add", "."]);
    await git(["-C", dir, "commit", "-qm", "add repo-wide guards"]);
    await git(["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"]);

    // 1. Clean repo -> nothing selected (guards do not run when nothing changed).
    const clean = await findAffectedTests(dir);
    assert.deepEqual(clean.selected, []);

    // 2. Even an unreferenced file change runs every repo-wide guard and nothing else.
    writeFile(dir, "notes/orphan.txt", "contains something to check\n");
    const orphan = await findAffectedTests(dir);
    const expectedGuards = [...REPO_WIDE_GUARDS].sort().map((file) => ({ file, reason: "repo-wide guard" }));
    assert.deepEqual(orphan.selected, expectedGuards);

    // 3. A src change selects its dependent tests plus every repo-wide guard, not unrelated tests.
    await git(["-C", dir, "checkout", "--", "notes/orphan.txt"]);
    writeFile(dir, "src/a.ts", 'export const A = "a3";\n');
    const srcChange = await findAffectedTests(dir);
    assert.deepEqual(
      srcChange.selected.map((s) => s.file),
      ["test/direct.test.ts", "test/transitive.test.ts", ...REPO_WIDE_GUARDS].sort(),
    );
    for (const guard of REPO_WIDE_GUARDS) {
      const entry = srcChange.selected.find((s) => s.file === guard);
      assert.equal(entry?.reason, "repo-wide guard", guard);
    }

    // 4. Editing a guard test itself keeps reason "changed" for it and "repo-wide guard" for the rest.
    await git(["-C", dir, "checkout", "--", "src/a.ts"]);
    writeFile(dir, "test/public-hosts.test.ts", 'import { it } from "node:test";\nit("edited", () => {});\n');
    const guardEdit = await findAffectedTests(dir);
    assert.equal(guardEdit.selected.find((s) => s.file === "test/public-hosts.test.ts")?.reason, "changed");
    for (const guard of REPO_WIDE_GUARDS.filter((g) => g !== "test/public-hosts.test.ts")) {
      assert.equal(guardEdit.selected.find((s) => s.file === guard)?.reason, "repo-wide guard", guard);
    }
  });
});
