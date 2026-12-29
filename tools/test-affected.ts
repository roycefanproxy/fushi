// Select and run only the test files a change can affect (`pnpm test:affected [--list] [--base <ref>]`).
//
// Changed files: `git diff --name-only <base>...HEAD` plus staged, unstaged, and untracked worktree files.
// Base defaults to the merge-base with `origin/main`, falling back to `main`; `--base <ref>` overrides.
//
// Import graph: scans `.ts` files under `src/`, `protocol/`, `test/`, and `tools/` for relative static
// `import ... from`, `export ... from`, side-effect `import "x"`, and dynamic `import("literal")` /
// `await import("literal")` specifiers (resolved with explicit extensions and directory `index.ts`; package
// imports ignored). Selected tests include changed `test/**/*.test.ts` files (still on disk) and every
// `test/**/*.test.ts` that imports a changed file directly or transitively.
//
// Non-TS data-file heuristic: tests also read non-TS files at runtime without importing them (goldens under
// `test/golden/`, docs read by link/reference tests, fixtures, snapshots, JSON/YAML/schema files, scripts).
// For each changed non-TS file:
//   1. Any changed `*.md` file anywhere (root `README.md` / `CLAUDE.md` included) selects
//      `test/docs-links.test.ts`.
//   2. Compute its repo-relative path, its parent and ancestor folder paths (stopping before bare `test` and
//      `src`), and its basename.
//   3. Select every `test/**/*.test.ts` whose source text contains a multi-segment path/folder needle
//      (matched on path boundaries so e.g. `packs/git` matches `"packs/git/tools.yaml"` without matching
//      `src/core/packs/git.ts`), or whose non-comment code contains a single-segment folder literal/prefix
//      (`"docs"`, `docs/`) or the basename on `[A-Za-z0-9_-]` boundaries (stripping comments keeps
//      walkthrough doc comments from pulling unrelated tests while catching `join(ROOT, "docs")` and
//      `readFileSync("a.json")`).
//   4. Also check non-test helpers under `test/` and scripts under `tools/` for multi-segment path/folder
//      matches and transitively select tests importing those helpers (catching e.g. `test/golden/...` via
//      `test/support/golden.ts`, `test/snapshots/owner-cards/*.json` via `test/support/owner-cards.ts`, and
//      `protocol/v1.schema.json` via `tools/gen-protocol.ts`).
//
// Repo-wide guards (`REPO_WIDE_GUARDS`): fast tests that walk the tree instead of importing changed files are
// always included whenever anything changed, with reason `repo-wide guard`.
//
// Run-all fallback: selects every `test/**/*.test.ts` (and prints why) when a change touches global config
// or tooling (`package.json`, `pnpm-lock.yaml`, `tsconfig*.json`, `.node-version`, `.nvmrc`, `biome.json*`,
// `.github/workflows/*.yml|yaml`, `tools/test-affected.ts`), or when git diff / the import graph cannot be
// built. Selected files are executed through `pnpm test:files` (preserving its fresh `$TMPDIR` cleanup and
// platform behaviour for `[mac]` tests).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { spawnProcess, spawnStreaming } from "../src/core/process/spawn.ts";

const SCAN_DIRS = ["src", "protocol", "test", "tools"] as const;

const DOCS_LINKS_TEST = "test/docs-links.test.ts";

/**
 * Fast repo-wide guard tests that walk the tree for a rule instead of importing the files they check.
 * Always included whenever any file changed (reason: `repo-wide guard`) because they take ~1s together and
 * catch real CI failures that no import edge reaches (a stray hostname, private term, import cycle, core
 * boundary leak, untagged `[mac]` skip, or concurrent `beforeEach` mutation).
 * (`test/golden-guard.test.ts` tests `tools/golden-guard.sh` on temp fixtures rather than walking this tree.)
 */
export const REPO_WIDE_GUARDS: readonly string[] = [
  "test/imports.test.ts",
  "test/mac-tags.test.ts",
  "test/no-lark-in-core.test.ts",
  "test/public-hosts.test.ts",
  "test/public-vocab.test.ts",
  "test/test-concurrency.test.ts",
];

const RUN_ALL_EXACT = new Set([
  "package.json",
  "pnpm-lock.yaml",
  ".node-version",
  ".nvmrc",
  "tools/test-affected.ts",
]);

export class UsageError extends Error {
  override name = "UsageError";
}

export interface SelectedTest {
  file: string;
  reason: string;
}

export interface AffectedResult {
  /** Base ref used for `git diff <base>...HEAD`, or undefined when fallback fired before diffing. */
  baseRef?: string;
  changedFiles: string[];
  selected: SelectedTest[];
  /** Present when every test file was selected as a safety fallback, with why. */
  runAllReason?: string;
}

export interface SelectOptions {
  /** Explicit `--base <ref>` override. Throws `UsageError` when the ref cannot be resolved. */
  base?: string;
}

export interface ImportGraphData {
  allTests: string[];
  sources: Map<string, string>;
  codeSources: Map<string, string>;
  imports: Map<string, string[]>;
  importers: Map<string, string[]>;
}

const cmpAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const toPosix = (p: string): string => p.replaceAll("\\", "/");

/** Whether changing `file` (repo-relative POSIX path) requires running the entire test suite. */
export function isRunAllTrigger(file: string): boolean {
  if (RUN_ALL_EXACT.has(file)) return true;
  if (/^tsconfig[^/]*\.json$/.test(file)) return true;
  if (/^biome\.json[^/]*$/.test(file)) return true;
  if (/^\.github\/workflows\/.+\.ya?ml$/.test(file)) return true;
  return false;
}

// ---- TypeScript import scanner ----

type Token = { kind: "word" | "string" | "template" | "number" | "punct"; value: string };

const BEFORE_REGEX = new Set("( , = : [ ! & | ? { } ; + - * % < > ~ ^ ${".split(" "));
const KEYWORDS_BEFORE_REGEX = new Set(
  "return typeof case do else in of void yield await delete new throw".split(" "),
);

function scanSource(src: string): { tokens: Token[]; code: string } {
  const tokens: Token[] = [];
  const codeChunks: string[] = [];
  const templateBraces: number[] = [];
  let braceDepth = 0;
  let i = 0;
  let keepFrom = 0;

  const flushCode = (end: number): void => {
    if (end > keepFrom) codeChunks.push(src.slice(keepFrom, end));
  };

  const regexAllowed = (): boolean => {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.kind === "punct") return BEFORE_REGEX.has(prev.value);
    if (prev.kind === "word") return KEYWORDS_BEFORE_REGEX.has(prev.value);
    return false;
  };

  const readString = (): string => {
    const quote = src[i];
    let out = "";
    i++;
    while (i < src.length && src[i] !== quote) {
      if (src[i] === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
      } else {
        out += src[i++] as string;
      }
    }
    if (i < src.length) i++;
    return out;
  };

  /** Reads template text from `i` (just after `` ` `` or a closing `}` of `${...}`). */
  const readTemplateChunk = (isStart: boolean): void => {
    let raw = "";
    while (i < src.length) {
      const c = src[i] as string;
      if (c === "\\") {
        raw += src[i + 1] ?? "";
        i += 2;
      } else if (c === "`") {
        i++;
        if (isStart) tokens.push({ kind: "template", value: raw });
        else tokens.push({ kind: "punct", value: "`" });
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templateBraces.push(braceDepth);
        tokens.push({ kind: "punct", value: "${" });
        return;
      } else {
        raw += c;
        i++;
      }
    }
  };

  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && next === "/") {
      flushCode(i);
      while (i < src.length && src[i] !== "\n") i++;
      keepFrom = i;
    } else if (c === "/" && next === "*") {
      flushCode(i);
      codeChunks.push(" ");
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      keepFrom = i;
    } else if (c === '"' || c === "'") {
      tokens.push({ kind: "string", value: readString() });
    } else if (c === "`") {
      i++;
      readTemplateChunk(true);
    } else if (c === "}" && templateBraces.length > 0 && templateBraces.at(-1) === braceDepth) {
      templateBraces.pop();
      i++;
      readTemplateChunk(false);
    } else if (c === "/" && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < src.length && (inClass || src[i] !== "/") && src[i] !== "\n") {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        i++;
      }
      if (i < src.length && src[i] === "/") i++;
      while (i < src.length && /[a-z]/i.test(src[i] as string)) i++;
      tokens.push({ kind: "punct", value: "/regex/" });
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j] as string)) j++;
      tokens.push({ kind: "word", value: src.slice(i, j) });
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w.]/.test(src[j] as string)) j++;
      tokens.push({ kind: "number", value: src.slice(i, j) });
      i = j;
    } else {
      if (c === "{") braceDepth++;
      else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ kind: "punct", value: c });
      i++;
    }
  }
  flushCode(src.length);
  return { tokens, code: codeChunks.join("") };
}

function specifiersFromTokens(t: readonly Token[]): string[] {
  const out: string[] = [];
  const at = (k: number): Token | undefined => t[k];
  const isWord = (k: number, w: string): boolean => at(k)?.kind === "word" && at(k)?.value === w;
  const isPunct = (k: number, p: string): boolean => at(k)?.kind === "punct" && at(k)?.value === p;

  const skipBraces = (openIdx: number): number => {
    let depth = 0;
    for (let j = openIdx; j < t.length; j++) {
      if (isPunct(j, "{")) depth++;
      else if (isPunct(j, "}")) {
        depth--;
        if (depth === 0) return j + 1;
      }
    }
    return -1;
  };

  for (let k = 0; k < t.length; k++) {
    const prev = at(k - 1);
    if (prev?.kind === "punct" && prev.value === ".") continue;

    if (isWord(k, "import")) {
      const n = at(k + 1);
      if (n?.kind === "string") {
        out.push(n.value);
      } else if (isPunct(k + 1, "(")) {
        const arg = at(k + 2);
        if (
          (arg?.kind === "string" || arg?.kind === "template") &&
          (isPunct(k + 3, ")") || isPunct(k + 3, ","))
        ) {
          out.push(arg.value);
        }
      } else {
        let j = k + 1;
        if (
          (isWord(j, "type") || isWord(j, "defer") || isWord(j, "source")) &&
          !isWord(j + 1, "from") &&
          !isPunct(j + 1, ",")
        ) {
          j++;
        }
        if (isPunct(j, "*")) {
          if (isWord(j + 1, "as") && at(j + 2)?.kind === "word") j += 3;
          else continue;
        } else if (isPunct(j, "{")) {
          j = skipBraces(j);
          if (j < 0) continue;
        } else if (at(j)?.kind === "word") {
          j++;
          if (isPunct(j, ",")) {
            j++;
            if (isPunct(j, "*") && isWord(j + 1, "as") && at(j + 2)?.kind === "word") {
              j += 3;
            } else if (isPunct(j, "{")) {
              j = skipBraces(j);
              if (j < 0) continue;
            } else {
              continue;
            }
          }
        } else {
          continue;
        }
        if (isWord(j, "from") && at(j + 1)?.kind === "string") {
          out.push(at(j + 1)?.value as string);
        }
      }
    } else if (isWord(k, "export")) {
      let j = k + 1;
      if (isWord(j, "type")) j++;
      if (isPunct(j, "*")) {
        j++;
        if (isWord(j, "as") && (at(j + 1)?.kind === "word" || at(j + 1)?.kind === "string")) j += 2;
      } else if (isPunct(j, "{")) {
        j = skipBraces(j);
        if (j < 0) continue;
      } else {
        continue;
      }
      if (isWord(j, "from") && at(j + 1)?.kind === "string") {
        out.push(at(j + 1)?.value as string);
      }
    }
  }
  return out;
}

/**
 * Extracts every module specifier imported or re-exported by `src`: static `import ... from`,
 * `export ... from`, side-effect `import "x"`, and dynamic `import("literal")` / `await import("literal")`
 * (including no-substitution template literals). Skips comments, strings, and regexes.
 */
export function importSpecifiers(src: string): string[] {
  return specifiersFromTokens(scanSource(src).tokens);
}

// ---- Filesystem discovery & import graph ----

function isRelativeSpecifier(spec: string): boolean {
  return spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/**
 * Resolves a relative specifier from `fromAbs` to a repo-relative POSIX path, or undefined if it escapes
 * `root` or cannot be mapped. Prefers existing files (explicit extension, `.js`→`.ts`, `+.ts`, `/index.ts`)
 * and falls back to the normalized target path when an explicit-extension import points to a deleted file.
 */
function resolveRelativeImport(root: string, fromAbs: string, spec: string): string | undefined {
  if (!isRelativeSpecifier(spec)) return undefined;
  const clean = spec.split(/[?#]/, 1)[0] ?? "";
  if (clean === "") return undefined;
  const base = resolve(dirname(fromAbs), clean);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".mts"),
    base.replace(/\.cjs$/, ".cts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  const hit = candidates.find(isFile);
  let targetAbs = hit;
  if (!targetAbs && /\.[A-Za-z0-9]+$/.test(clean)) {
    targetAbs = base
      .replace(/\.js$/, ".ts")
      .replace(/\.mjs$/, ".mts")
      .replace(/\.cjs$/, ".cts");
  }
  if (!targetAbs) return undefined;
  const rel = toPosix(relative(root, targetAbs));
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) return undefined;
  return rel;
}

function walkTsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(abs, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(abs);
    }
  }
}

/** Lists every `.test.ts` file under `test/` in `root` as sorted repo-relative POSIX paths. */
export function discoverTestFiles(root: string): string[] {
  const testDir = join(root, "test");
  if (!existsSync(testDir)) return [];
  const absFiles: string[] = [];
  walkTsFiles(testDir, absFiles);
  return absFiles
    .map((f) => toPosix(relative(root, f)))
    .filter((f) => f.endsWith(".test.ts"))
    .sort(cmpAscii);
}

/** Builds the forward and reverse relative-import graph across `src/`, `protocol/`, `test/`, and `tools/`. */
export function buildImportGraph(root: string): ImportGraphData {
  const absFiles: string[] = [];
  for (const dir of SCAN_DIRS) {
    const full = join(root, dir);
    if (existsSync(full) && statSync(full).isDirectory()) walkTsFiles(full, absFiles);
  }
  absFiles.sort(cmpAscii);

  const sources = new Map<string, string>();
  const codeSources = new Map<string, string>();
  const imports = new Map<string, string[]>();
  const reverseSets = new Map<string, Set<string>>();
  const allTests: string[] = [];

  for (const abs of absFiles) {
    const rel = toPosix(relative(root, abs));
    const src = readFileSync(abs, "utf8");
    const { tokens, code } = scanSource(src);
    sources.set(rel, src);
    codeSources.set(rel, code);
    if (rel.startsWith("test/") && rel.endsWith(".test.ts")) allTests.push(rel);

    const targets = new Set<string>();
    for (const spec of specifiersFromTokens(tokens)) {
      const target = resolveRelativeImport(root, abs, spec);
      if (!target || target === rel) continue;
      targets.add(target);
      let rev = reverseSets.get(target);
      if (!rev) {
        rev = new Set();
        reverseSets.set(target, rev);
      }
      rev.add(rel);
    }
    imports.set(rel, [...targets].sort(cmpAscii));
  }

  const importers = new Map<string, string[]>();
  for (const [target, rev] of reverseSets) {
    importers.set(target, [...rev].sort(cmpAscii));
  }
  allTests.sort(cmpAscii);
  return { allTests, sources, codeSources, imports, importers };
}

// ---- Selection logic ----

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Top-level code roots that are never useful as data-file ancestor folder needles. */
const SKIP_ANCESTOR_DIRS = new Set(["test", "src"]);

function ancestorDirs(file: string): string[] {
  const dirs: string[] = [];
  let cur = posix.dirname(file);
  while (cur !== "" && cur !== "." && cur !== "/") {
    if (!SKIP_ANCESTOR_DIRS.has(cur)) dirs.push(cur);
    const next = posix.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return dirs;
}

/**
 * Matches a file path or basename on identifier/hyphen boundaries (and, for multi-segment paths, not
 * immediately after another directory segment such as `core/packs/git.ts`, while still matching `./` and
 * `../`).
 */
function makeFileNeedleRegex(needle: string): RegExp {
  const esc = escapeRe(needle);
  if (needle.includes("/")) {
    return new RegExp(`(?<![A-Za-z0-9_.-])(?<![A-Za-z0-9_-]/)${esc}(?![A-Za-z0-9_-])`);
  }
  return new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`);
}

/**
 * Matches a folder path referenced as a path or exact quoted segment (`"docs"`, `docs/`, `test/golden/`,
 * `../packs/git/`), avoiding bare words, phrase strings (`"bookkeeping tools"`), possessives (`tools'`), and
 * unrelated nested paths (`src/core/packs/git.ts`, `src/core/protocol/`).
 */
function makeDirNeedleRegex(dir: string): RegExp {
  const esc = escapeRe(dir);
  if (dir.includes("/")) {
    return new RegExp(`(?<![A-Za-z0-9_.-])(?<![A-Za-z0-9_-]/)${esc}(?![A-Za-z0-9_.-])`);
  }
  return new RegExp(
    `(?<![A-Za-z0-9_.-])(?<![A-Za-z0-9_-]/)${esc}/|(?<=")${esc}(?=")|(?<=')${esc}(?=')|(?<=\`)${esc}(?=\`)`,
  );
}

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items.filter((s) => s !== ""))];
}

/**
 * Computes affected test files (each with a single highest-priority reason) from `changedFiles` and `graph`.
 */
export function selectFromGraph(
  changedFiles: readonly string[],
  graph: ImportGraphData,
): { selected: SelectedTest[]; runAllReason?: string } {
  const sortedChanges = uniqueStrings(changedFiles.map(toPosix)).sort(cmpAscii);
  if (sortedChanges.length === 0) return { selected: [] };

  const triggers = sortedChanges.filter(isRunAllTrigger);
  if (triggers.length > 0) {
    const runAllReason = `changed ${triggers.join(", ")}`;
    return {
      selected: graph.allTests.map((file) => ({ file, reason: `all (${runAllReason})` })),
      runAllReason,
    };
  }

  const allTestsSet = new Set(graph.allTests);
  const reasons = new Map<string, string>();

  // 1. Changed test files that still exist on disk.
  for (const f of sortedChanges) {
    if (allTestsSet.has(f)) reasons.set(f, "changed");
  }

  // 2. Direct and transitive reverse-import traversal from every changed file (shortest path wins).
  const visited = new Map<string, string[]>();
  const queue: string[] = [];
  for (const seed of sortedChanges) {
    visited.set(seed, [seed]);
    queue.push(seed);
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head] as string;
    const chain = visited.get(cur) as string[];
    for (const imp of graph.importers.get(cur) ?? []) {
      if (visited.has(imp)) continue;
      const nextChain = [imp, ...chain];
      visited.set(imp, nextChain);
      queue.push(imp);
      if (allTestsSet.has(imp) && !reasons.has(imp)) {
        const target = nextChain.at(-1) as string;
        const hops = nextChain.slice(1, -1);
        const reason = hops.length === 0 ? `imports ${target}` : `imports ${target} via ${hops.join(" -> ")}`;
        reasons.set(imp, reason);
      }
    }
  }

  // 3. Non-TS runtime data-file heuristic: match repo-relative path, parent folder, or basename in test
  //    sources, plus multi-segment path matches in test helpers and tools propagated via imports.
  const helperFiles = [...graph.sources.keys()]
    .filter((f) => (f.startsWith("test/") && !allTestsSet.has(f)) || f.startsWith("tools/"))
    .sort(cmpAscii);

  const nonTsChanges = sortedChanges.filter((f) => !f.endsWith(".ts"));
  for (const file of nonTsChanges) {
    if (
      file.toLowerCase().endsWith(".md") &&
      allTestsSet.has(DOCS_LINKS_TEST) &&
      !reasons.has(DOCS_LINKS_TEST)
    ) {
      reasons.set(DOCS_LINKS_TEST, `checks markdown links (${file})`);
    }

    const dirs = ancestorDirs(file);
    const base = posix.basename(file);

    const multiNeedles: RegExp[] = [
      ...(file.includes("/") ? [makeFileNeedleRegex(file)] : []),
      ...dirs.filter((d) => d.includes("/")).map(makeDirNeedleRegex),
    ];
    const singleNeedles: RegExp[] = [
      ...dirs.filter((d) => !d.includes("/")).map(makeDirNeedleRegex),
      makeFileNeedleRegex(base),
    ];

    for (const testFile of graph.allTests) {
      if (reasons.has(testFile)) continue;
      const raw = graph.sources.get(testFile) ?? "";
      const code = graph.codeSources.get(testFile) ?? raw;
      if (multiNeedles.some((re) => re.test(raw)) || singleNeedles.some((re) => re.test(code))) {
        reasons.set(testFile, `mentions ${file}`);
      }
    }

    if (multiNeedles.length === 0) continue;

    const matchedHelpers: string[] = [];
    for (const helper of helperFiles) {
      const src = graph.sources.get(helper) ?? "";
      if (multiNeedles.some((re) => re.test(src))) matchedHelpers.push(helper);
    }
    if (matchedHelpers.length === 0) continue;

    const hVisited = new Map<string, string[]>();
    const hQueue: string[] = [];
    for (const h of matchedHelpers) {
      hVisited.set(h, [h]);
      hQueue.push(h);
    }
    for (let head = 0; head < hQueue.length; head++) {
      const cur = hQueue[head] as string;
      const chain = hVisited.get(cur) as string[];
      for (const imp of graph.importers.get(cur) ?? []) {
        if (hVisited.has(imp)) continue;
        const nextChain = [imp, ...chain];
        hVisited.set(imp, nextChain);
        hQueue.push(imp);
        if (allTestsSet.has(imp) && !reasons.has(imp)) {
          reasons.set(imp, `mentions ${file} via ${nextChain.slice(1).join(" -> ")}`);
        }
      }
    }
  }

  // 4. Always include fast repo-wide tree-walking guard tests whenever anything changed.
  for (const guard of REPO_WIDE_GUARDS) {
    if (allTestsSet.has(guard) && !reasons.has(guard)) {
      reasons.set(guard, "repo-wide guard");
    }
  }

  const selected = [...reasons.entries()]
    .sort(([a], [b]) => cmpAscii(a, b))
    .map(([file, reason]) => ({ file, reason }));
  return { selected };
}

// ---- Git diffing ----

async function runGit(
  root: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const r = await spawnProcess(["git", "-c", "core.quotepath=false", ...args], {
    env: {
      kind: "allowlist",
      extra: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    },
    secrets: new Map(),
    cwd: root,
    timeoutMs: 30_000,
    capture: { bytes: 64 * 1024 * 1024 },
  });
  return { ok: r.exitCode === 0, stdout: r.stdout.text, stderr: r.stderr.text };
}

const parseNulPaths = (text: string): string[] =>
  text
    .split("\0")
    .filter((p) => p !== "")
    .map(toPosix);

/**
 * Returns the base ref and every changed file in `root`: committed changes since `<base>...HEAD`, plus
 * staged, unstaged, and untracked non-ignored files in the worktree.
 */
export async function findChangedFiles(
  root: string,
  base?: string,
): Promise<{ baseRef: string; files: string[] }> {
  const head = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok) {
    if (base !== undefined) throw new UsageError("cannot diff against --base: repository has no commits");
    throw new Error("repository has no commits");
  }

  let baseRef: string | undefined;
  if (base !== undefined) {
    const valid = await runGit(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (!valid.ok) throw new UsageError(`unknown --base ref: ${base}`);
    const mb = await runGit(root, ["merge-base", base, "HEAD"]);
    if (!mb.ok) throw new UsageError(`no merge-base between ${base} and HEAD`);
    baseRef = base;
  } else {
    for (const candidate of ["origin/main", "main"]) {
      const mb = await runGit(root, ["merge-base", candidate, "HEAD"]);
      if (mb.ok) {
        baseRef = candidate;
        break;
      }
    }
    if (baseRef === undefined) {
      throw new Error("could not find merge-base with origin/main or main");
    }
  }

  const [committed, staged, unstaged, untracked] = await Promise.all([
    runGit(root, ["diff", "--name-only", "--no-renames", "-z", `${baseRef}...HEAD`]),
    runGit(root, ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"]),
    runGit(root, ["diff", "--name-only", "--no-renames", "-z"]),
    runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  for (const [label, res] of [
    ["git diff <base>...HEAD", committed],
    ["git diff --cached", staged],
    ["git diff", unstaged],
    ["git ls-files --others", untracked],
  ] as const) {
    if (!res.ok) throw new Error(`${label} failed: ${res.stderr.trim() || "unknown error"}`);
  }

  const files = new Set<string>();
  for (const res of [committed, staged, unstaged, untracked]) {
    for (const p of parseNulPaths(res.stdout)) files.add(p);
  }
  return { baseRef, files: [...files].sort(cmpAscii) };
}

/** End-to-end affected test selection for `root`, with run-all safety fallback when graph/git fails. */
export async function findAffectedTests(root: string, options: SelectOptions = {}): Promise<AffectedResult> {
  let baseRef: string;
  let changedFiles: string[];
  try {
    const changed = await findChangedFiles(root, options.base);
    baseRef = changed.baseRef;
    changedFiles = changed.files;
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const why = (err as Error).message || String(err);
    const allTests = discoverTestFiles(root);
    return {
      changedFiles: [],
      selected: allTests.map((file) => ({ file, reason: `all (${why})` })),
      runAllReason: why,
    };
  }

  if (changedFiles.length === 0) {
    return { baseRef, changedFiles: [], selected: [] };
  }

  const triggers = changedFiles.filter(isRunAllTrigger);
  if (triggers.length > 0) {
    const runAllReason = `changed ${triggers.join(", ")}`;
    const allTests = discoverTestFiles(root);
    return {
      baseRef,
      changedFiles,
      selected: allTests.map((file) => ({ file, reason: `all (${runAllReason})` })),
      runAllReason,
    };
  }

  let graph: ImportGraphData;
  try {
    graph = buildImportGraph(root);
  } catch (err) {
    const why = `could not build import graph: ${(err as Error).message || String(err)}`;
    const allTests = discoverTestFiles(root);
    return {
      baseRef,
      changedFiles,
      selected: allTests.map((file) => ({ file, reason: `all (${why})` })),
      runAllReason: why,
    };
  }

  const { selected, runAllReason } = selectFromGraph(changedFiles, graph);
  return {
    baseRef,
    changedFiles,
    selected,
    ...(runAllReason !== undefined ? { runAllReason } : {}),
  };
}

// ---- CLI ----

const USAGE = "usage: pnpm test:affected [--list] [--base <ref>]";

export function parseArgs(argv: readonly string[]): { list: boolean; base?: string; help: boolean } {
  let list = false;
  let base: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") continue;
    if (arg === "--list") {
      list = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--base") {
      const val = argv[++i];
      if (!val) throw new UsageError(`--base requires a ref\n${USAGE}`);
      base = val;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val) throw new UsageError(`--base requires a ref\n${USAGE}`);
      base = val;
    } else {
      throw new UsageError(`unknown argument: ${arg}\n${USAGE}`);
    }
  }
  return { list, help, ...(base !== undefined ? { base } : {}) };
}

/** Runs the selected test files through `pnpm test:files`, streaming output and forwarding signals. */
async function runTestFiles(root: string, files: readonly string[]): Promise<number> {
  const child = spawnStreaming(["pnpm", "test:files", ...files], {
    env: { kind: "ownerMinusSecrets", never: [] },
    secrets: new Map(),
    cwd: root,
    onStderr: (text) => process.stderr.write(text),
  });
  child.stdin.end();
  const forward = (sig: NodeJS.Signals) => {
    child.kill(sig);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);

  let stdoutDoneFlag = false;
  const stdoutDone = new Promise<void>((resolveDone) => {
    child.stdout.on("data", (chunk: Buffer) => process.stdout.write(chunk));
    const done = () => {
      if (stdoutDoneFlag) return;
      stdoutDoneFlag = true;
      resolveDone();
    };
    child.stdout.once("end", done);
    child.stdout.once("close", done);
  });

  const exit = await new Promise<{ code: number | null; sig: NodeJS.Signals | null; err?: Error }>(
    (resolveExit) => {
      child.once("error", (err) => resolveExit({ code: null, sig: null, err }));
      child.once("exit", (code, sig) => resolveExit({ code, sig }));
    },
  );
  if (!exit.err) await stdoutDone;
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);

  if (exit.err) {
    process.stderr.write(`test:affected: failed to run pnpm test:files: ${exit.err.message}\n`);
    return 1;
  }
  if (exit.sig) return 128;
  return exit.code ?? 1;
}

async function main(argv: readonly string[]): Promise<number> {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const top = await runGit(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const root = top.ok && top.stdout.trim() !== "" ? top.stdout.trim() : process.cwd();

  let result: AffectedResult;
  try {
    result = await findAffectedTests(root, opts.base !== undefined ? { base: opts.base } : {});
  } catch (err) {
    process.stderr.write(`test:affected: ${(err as Error).message}\n`);
    return err instanceof UsageError ? 2 : 1;
  }

  if (result.selected.length === 0) {
    process.stdout.write("test:affected: no affected tests\n");
    return 0;
  }

  const noun = result.selected.length === 1 ? "test file" : "test files";

  if (opts.list) {
    if (result.runAllReason !== undefined) {
      process.stdout.write(
        `test:affected: all ${result.selected.length} ${noun} selected (${result.runAllReason})\n`,
      );
    }
    for (const { file, reason } of result.selected) {
      process.stdout.write(`${file}  ${reason}\n`);
    }
    return 0;
  }

  if (result.runAllReason !== undefined) {
    process.stdout.write(
      `test:affected: running all ${result.selected.length} ${noun} (${result.runAllReason})\n`,
    );
  } else {
    process.stdout.write(`test:affected: running ${result.selected.length} affected ${noun}:\n`);
    for (const { file, reason } of result.selected) {
      process.stdout.write(`  ${file}  ${reason}\n`);
    }
  }

  return runTestFiles(
    root,
    result.selected.map((s) => s.file),
  );
}

if (import.meta.main) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  process.exitCode = await main(process.argv.slice(2));
}
