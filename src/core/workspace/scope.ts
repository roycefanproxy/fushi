// A coding session's scope and the repo's sensitive paths (owner decision 2026-12-19, clean writers step 3;
// design: clean writers §2). fushid decides both, never a model:
//   - Scope: every brief names the path globs its coding session may change (`Brief.paths`), and the
//     owner's tap on a card may widen them (`brief_scope`). A push whose changes touch a path outside them is
//     refused, naming the paths.
//   - Sensitive paths: dependency manifests and lock files, CI and build config, auth and secrets code, the
//     repo's agent instruction files and FUSHI's own files (`DEFAULT_SENSITIVE`), plus a repo's own
//     `sensitive` list in repos.yaml, plus any symlink or submodule. A push that changes one, in scope or not,
//     from any coding session, waits for the owner's card with the full diff of those files.
//
// The glob language is small on purpose: `/`-separated segments; `*` any run of characters within a segment,
// `?` one character, `**` as a whole segment any number of segments (none included). No braces, classes or
// negation. A glob naming a folder in full covers everything under it (`src/pay` and `src/pay/**` both cover
// `src/pay/retry.go`), as git's ignore rules do. Scope matches case-sensitively (on the code host `Src/` is
// another folder, so a looser match would let a push escape its scope); sensitive paths match ignoring case
// (macOS and Windows checkouts read `Package.json` as `package.json`), so a case trick only adds cards.
// Pure: the changes that feed them are computed by ./worktrees.ts `reviewPush`, from objects it checked.

/** A brief's scope, at most: globs, and characters per glob. */
export const SCOPE_LIMITS = { globs: 20, glob: 200 } as const;
/** A repo's `sensitive` list, at most. */
export const SENSITIVE_MAX = 50;

/** Git's modes of a symlink and of a submodule (a gitlink). */
export const SYMLINK_MODE = "120000";
export const GITLINK_MODE = "160000";

/**
 * The sensitive paths of every repo (owner decision 2026-12-19, design decision 3: the default list; a repo's
 * `sensitive` adds to it). Generic names only, by kind.
 */
export const DEFAULT_SENSITIVE: Readonly<Record<string, readonly string[]>> = {
  "dependency manifests and lock files": [
    "**/package.json",
    "**/package-lock.json",
    "**/npm-shrinkwrap.json",
    "**/pnpm-lock.yaml",
    "**/pnpm-workspace.yaml",
    "**/yarn.lock",
    "**/.yarnrc*",
    "**/.npmrc",
    "**/bun.lock*",
    "**/deno.json*",
    "**/deno.lock",
    "**/go.mod",
    "**/go.sum",
    "**/go.work",
    "**/go.work.sum",
    "**/Cargo.toml",
    "**/Cargo.lock",
    "**/requirements*.txt",
    "**/constraints*.txt",
    "**/pyproject.toml",
    "**/poetry.lock",
    "**/uv.lock",
    "**/Pipfile",
    "**/Pipfile.lock",
    "**/setup.py",
    "**/setup.cfg",
    "**/Gemfile",
    "**/Gemfile.lock",
    "**/*.gemspec",
    "**/pom.xml",
    "**/build.gradle*",
    "**/settings.gradle*",
    "**/gradle.properties",
    "**/gradle/wrapper/**",
    "**/composer.json",
    "**/composer.lock",
    "**/Package.swift",
    "**/Package.resolved",
    "**/Podfile",
    "**/Podfile.lock",
    "**/*.csproj",
    "**/packages.lock.json",
    "**/mix.exs",
    "**/mix.lock",
    "**/.tool-versions",
    "**/.nvmrc",
    "**/.node-version",
    "**/mise.toml",
    "**/.mise.toml",
    "**/rust-toolchain*",
    "**/.cargo/config*",
    "**/.pnpmfile.cjs",
    ".yarn/releases/**",
    ".yarn/plugins/**",
    "vendor/**",
    "third_party/**",
  ],
  "CI and build config": [
    ".github/**",
    ".gitlab-ci.yml",
    ".gitlab/**",
    ".circleci/**",
    ".buildkite/**",
    ".travis.yml",
    ".drone.yml",
    "azure-pipelines.yml",
    "bitbucket-pipelines.yml",
    "**/Jenkinsfile",
    "**/Makefile",
    "**/GNUmakefile",
    "**/*.mk",
    "**/Dockerfile*",
    "**/*.dockerfile",
    "**/docker-compose*",
    "**/compose.yaml",
    "**/compose.yml",
    "**/BUILD",
    "**/BUILD.bazel",
    "**/WORKSPACE*",
    "**/MODULE.bazel*",
    "**/*.bzl",
    "**/.bazelrc",
    "**/CMakeLists.txt",
    "**/*.cmake",
    "**/Taskfile.y*ml",
    "**/justfile",
    "**/.pre-commit-config.yaml",
    "**/lefthook.y*ml",
    "**/build.rs",
    "**/conftest.py",
    "**/tox.ini",
    "**/noxfile.py",
    "**/*.config.js",
    "**/*.config.cjs",
    "**/*.config.mjs",
    "**/*.config.ts",
    "**/.lfsconfig",
    ".husky/**",
    ".devcontainer/**",
    ".vscode/**",
    "**/.envrc",
    "**/.gitattributes",
    ".gitmodules",
    "**/CODEOWNERS",
  ],
  "auth and secrets code": [
    "**/*auth*",
    "**/*secret*",
    "**/*credential*",
    "**/*passw*",
    "**/.env",
    "**/.env.*",
    "**/*.pem",
    "**/*.key",
    "**/.netrc",
  ],
  "agent instruction files": [
    "**/AGENTS.md",
    "**/AGENT.md",
    "**/CLAUDE.md",
    "**/CLAUDE.local.md",
    "**/GEMINI.md",
    "**/.claude/**",
    "**/.cursor/**",
    "**/.cursorrules",
    "**/.windsurfrules",
    "**/.clinerules*",
    "**/.mcp.json",
    "**/.codex/**",
    "**/.agents/**",
    "skills/**",
    ".github/copilot-instructions.md",
  ],
  "FUSHI's own files": ["**/.fushi/**"],
};

/** Every default sensitive glob, with its kind. */
const DEFAULTS: ReadonlyArray<{ glob: string; kind: string }> = Object.entries(DEFAULT_SENSITIVE).flatMap(
  ([kind, globs]) => globs.map((glob) => ({ glob, kind })),
);

/** Why `g` isn't a glob of this language (a brief's scope, a repo's `sensitive`), or undefined. */
export function globProblem(g: string): string | undefined {
  if (g.length === 0) return "a glob isn't empty";
  if (g.length > SCOPE_LIMITS.glob) return `a glob is at most ${SCOPE_LIMITS.glob} characters`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (/[\u0000-\u001f\u007f\\]/.test(g))
    return "a glob has no backslash, tab, line break or control character";
  if (g.startsWith("/")) return "a glob is relative to the repo's root: no leading /";
  if (/[[\]{}!]/.test(g)) return "a glob has no [ ], { } or ! (only *, ? and **)";
  const segs = g.split("/");
  if (segs.some((s) => s === "")) return "a glob has no empty segment (// or a trailing /)";
  if (segs.some((s) => s === "." || s === "..")) return "a glob has no . or .. segment";
  if (segs.some((s) => s.includes("**") && s !== "**")) return "** is a whole segment (a/**/b, not a**b)";
  if (segs.some((s) => s.toLowerCase() === ".git")) return "a glob never names .git";
  return undefined;
}

const cache = new Map<string, RegExp>();

/** `glob` as an anchored regular expression over one path (see the header for the language). */
function compile(glob: string, nocase: boolean): RegExp {
  const key = `${nocase ? "i" : "s"}\0${glob}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const segs = glob.split("/");
  let re = "^";
  segs.forEach((s, i) => {
    const last = i === segs.length - 1;
    if (s === "**") {
      // Any number of whole segments, none included, with the separators around them.
      re += i === 0 ? (last ? ".*" : "(?:[^/]+/)*") : last ? "(?:/.*)?" : "(?:/[^/]+)*";
      return;
    }
    // A leading `**` already ends with its separator.
    re += i === 0 || (i === 1 && segs[0] === "**") ? "" : "/";
    re += s
      .split("")
      .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^$()|\\]/g, "\\$&")))
      .join("");
  });
  re += "$";
  const out = new RegExp(re, nocase ? "iu" : "u");
  if (cache.size > 2000) cache.clear();
  cache.set(key, out);
  return out;
}

/**
 * Whether `glob` covers `path`: matches it, or one of the folders it is in. A scope's glob covers a folder's
 * contents only when it names the folder in full (its last part has no `*` or `?`, or is `**`): `pay` and
 * `pay/**` cover `pay/retry.go`, but `**\/*.md` doesn't cover `notes.md/run.go`. A sensitive glob (`anyFolder`)
 * covers whatever is under anything it matches (`**\/*auth*` covers `src/auth/login.go`). `nocase` compares
 * with Unicode case folding after NFKC (macOS reads `pacKage.json`, with a Kelvin sign, as `package.json`).
 */
export function globCovers(
  glob: string,
  path: string,
  o: { nocase?: boolean; anyFolder?: boolean } = {},
): boolean {
  const g = o.nocase ? glob.normalize("NFKC") : glob;
  const p = o.nocase ? path.normalize("NFKC") : path;
  const re = compile(g, o.nocase === true);
  if (re.test(p)) return true;
  const last = g.split("/").at(-1) ?? "";
  if (!o.anyFolder && last !== "**" && /[*?]/.test(last)) return false;
  const segs = p.split("/");
  for (let n = segs.length - 1; n >= 1; n--) if (re.test(segs.slice(0, n).join("/"))) return true;
  return false;
}

/** Whether a glob is wildcards only (`*`, `?*`, `**`, `*` and `**` as parts): it covers (nearly) the whole repo. */
export function wildcardOnly(glob: string): boolean {
  return glob.split("/").every((s) => /^[*?]+$/.test(s));
}

/** The globs among `globs` that cover `path`. */
export function covering(
  globs: readonly string[],
  path: string,
  o: { nocase?: boolean; anyFolder?: boolean } = {},
): string[] {
  return globs.filter((g) => globCovers(g, path, o));
}

/** One change a push carries: a path, and its mode before and after (`000000` when absent). */
export interface PathChange {
  path: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  /** git's status letter: A, D, M, T. */
  status: string;
}

/** A repo's sensitive globs: the defaults, then its own `sensitive`, then its skills folder. */
export function sensitiveGlobs(repo: {
  sensitive?: readonly string[] | undefined;
  skillsDir?: string | undefined;
}): Array<{ glob: string; kind: string }> {
  return [
    ...DEFAULTS,
    ...(repo.sensitive ?? []).map((glob) => ({ glob, kind: "the repo's own sensitive list" })),
    ...(repo.skillsDir ? [{ glob: repo.skillsDir, kind: "the repo's skills folder" }] : []),
  ];
}

/** Why a change is sensitive: the kind of the first glob that covers it, or a symlink or a submodule. */
export function sensitiveWhy(
  c: Pick<PathChange, "path" | "oldMode" | "newMode">,
  globs: ReadonlyArray<{ glob: string; kind: string }>,
): string | undefined {
  if (c.oldMode === GITLINK_MODE || c.newMode === GITLINK_MODE) return "a submodule";
  if (c.oldMode === SYMLINK_MODE || c.newMode === SYMLINK_MODE) return "a symlink";
  const g = globs.find((x) => globCovers(x.glob, c.path, { nocase: true, anyFolder: true }));
  return g ? `${g.kind} (\`${g.glob}\`)` : undefined;
}

/** What a push carries against its scope and the sensitive paths. */
export interface PushReview {
  /** Paths outside the scope, sorted, each once. */
  outside: string[];
  /** Net changes (base → tip) to sensitive paths, with why each is sensitive. */
  sensitive: Array<PathChange & { why: string }>;
  /**
   * Sensitive paths whose history the card wouldn't show: a commit changes one that the net diff doesn't, or
   * gives one a version other than its final one (a merge keeps that commit).
   */
  historyOnly: string[];
}

const ZEROS = /^0+$/;

/**
 * Reviews a push: `net`, the tree diff from the base to the tip, and `history`, every commit's own changes
 * in base..tip (merges against each parent). Scope covers both: a commit's change outside the scope is
 * refused even when a later one undoes it, since a merge keeps the commits. A sensitive file shows on the
 * card as base → tip, so a commit holding any other version of it is refused too.
 */
export function reviewPush(
  net: readonly PathChange[],
  history: readonly PathChange[],
  scope: readonly string[],
  sensitive: ReadonlyArray<{ glob: string; kind: string }>,
): PushReview {
  const all = new Set([...net.map((c) => c.path), ...history.map((c) => c.path)]);
  const outside = [...all].filter((p) => covering(scope, p).length === 0).sort();
  const final = new Map(net.map((c) => [c.path, c]));
  const sens = net.flatMap((c) => {
    const why = sensitiveWhy(c, sensitive);
    return why ? [{ ...c, why }] : [];
  });
  const hidden = history.filter((c) => {
    if (!sensitiveWhy(c, sensitive)) return false;
    const f = final.get(c.path);
    if (!f) return true;
    return !ZEROS.test(c.newSha) && (c.newSha !== f.newSha || c.newMode !== f.newMode);
  });
  return { outside, sensitive: sens, historyOnly: [...new Set(hidden.map((c) => c.path))].sort() };
}

/** At most `n` paths, one per line, then "… and N more". */
export function listPaths(paths: readonly string[], n = 20): string {
  const shown = paths.slice(0, n).map((p) => `  ${JSON.stringify(p).slice(1, -1)}`);
  return [...shown, ...(paths.length > n ? [`  … and ${paths.length - n} more`] : [])].join("\n");
}
