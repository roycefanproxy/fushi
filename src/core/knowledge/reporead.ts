// Reading a registered repo's tracked files for knowledge (walkthrough knowledge.md §2.8): at the commit FUSHI
// already reads the repo at, from git objects only, never a working tree. The read commit is the code tools'
// and coding starts' rule: the tip of `refs/remotes/origin/<defaultBranch>` in the repo's read path
// (`ResolvedRepo.gitDir`: FUSHI's own clone once it is ready, a legacy entry's `.git`), as last fetched.
// Never a local branch, never uncommitted work: registered repos are trusted at a commit (safeguards
// decision 1). Pure apart from git; the git port is the skills sources' (src/core/packs/git.ts).
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { ResolvedRepo } from "../config/schema.ts";
import type { SourceGit, TreeEntry } from "../packs/git.ts";
import { linkStaysInside } from "../packs/sources.ts";

/** What knowledge reads of git. */
export type RepoGit = Pick<SourceGit, "resolve" | "lsTree" | "blobs"> &
  Partial<Pick<SourceGit, "shortstat" | "lastChange">>;

/** The ref a repo is read at: its default branch as last fetched from its remote. */
export function readRef(repo: Pick<ResolvedRepo, "defaultBranch">): string {
  return `refs/remotes/origin/${repo.defaultBranch}`;
}

/** The commit FUSHI reads `repo` at, or undefined when that ref isn't there (a clone not ready, never fetched). */
export async function readCommit(
  git: Pick<RepoGit, "resolve">,
  repo: Pick<ResolvedRepo, "gitDir" | "defaultBranch">,
): Promise<string | undefined> {
  const c = await git.resolve(repo.gitDir, readRef(repo));
  return c !== undefined && /^[0-9a-f]{40}$/.test(c) ? c : undefined;
}

export type TrackedFiles =
  | { ok: true; files: Map<string, Buffer> }
  | { ok: false; missing: string; reason: string };

/**
 * The tracked files `paths` at `commit`, each a regular file there. A link is followed once, inside the
 * repo (`CLAUDE.md -> AGENTS.md`); a folder, a submodule or a path that isn't there is missing.
 */
export async function readTracked(
  git: Pick<RepoGit, "lsTree" | "blobs">,
  gitDir: string,
  commit: string,
  paths: readonly string[],
): Promise<TrackedFiles> {
  const find = async (want: readonly string[]) => {
    const entries = want.length === 0 ? [] : await git.lsTree(gitDir, commit, [...want]);
    return new Map(entries.filter((e) => want.includes(e.path)).map((e) => [e.path, e] as const));
  };
  const first = await find(paths);
  const links = new Map<string, string>();
  const real = new Map<string, TreeEntry>();
  const linkBlobs = await git.blobs(gitDir, [
    ...new Set([...first.values()].filter((e) => e.mode === "120000").map((e) => e.sha)),
  ]);
  for (const p of paths) {
    const e = first.get(p);
    if (e === undefined || e.type !== "blob")
      return { ok: false, missing: p, reason: `${p} isn't a file at ${commit.slice(0, 12)}` };
    if (e.mode !== "120000") {
      real.set(p, e);
      continue;
    }
    const target = (linkBlobs.get(e.sha) ?? Buffer.alloc(0)).toString("utf8");
    if (!linkStaysInside(p, target)) return { ok: false, missing: p, reason: `${p} links outside the repo` };
    links.set(p, posix.normalize(posix.join(posix.dirname(p), target)));
  }
  if (links.size > 0) {
    const second = await find([...new Set(links.values())]);
    for (const [p, t] of links) {
      const e = second.get(t);
      if (e === undefined || e.type !== "blob" || e.mode === "120000")
        return { ok: false, missing: p, reason: `${p} links to ${t}, which isn't a file` };
      real.set(p, e);
    }
  }
  const blobs = await git.blobs(gitDir, [...new Set([...real.values()].map((e) => e.sha))]);
  const files = new Map<string, Buffer>();
  for (const p of paths) {
    const e = real.get(p) as TreeEntry;
    const b = blobs.get(e.sha);
    if (b === undefined) return { ok: false, missing: p, reason: `${p}'s content is missing` };
    files.set(p, b);
  }
  return { ok: true, files };
}

export function sha256(b: Buffer | string): string {
  return createHash("sha256").update(b).digest("hex");
}

/** A markdown file's YAML front matter (as text) and its body. */
export function splitFrontMatter(text: string): { front?: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? { front: m[1] as string, body: text.slice(m[0].length) } : { body: text };
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * A markdown file's relative links resolved against its repo path: `[x](../y.md#z)` in `a/b/c.md` becomes
 * `[x](a/y.md#z)`, repo-relative. Absolute URLs, anchors and links that leave the repo stay as written.
 */
export function rewriteLinks(text: string, path: string): string {
  const dir = posix.dirname(path);
  const fix = (target: string): string => {
    if (target === "" || target.startsWith("#") || SCHEME.test(target) || target.startsWith("//"))
      return target;
    const hash = target.indexOf("#");
    const file = hash >= 0 ? target.slice(0, hash) : target;
    const anchor = hash >= 0 ? target.slice(hash) : "";
    if (file === "") return target;
    const joined = file.startsWith("/") ? file.slice(1) : posix.join(dir === "." ? "" : dir, file);
    const n = posix.normalize(joined);
    if (n === ".." || n.startsWith("../") || n.startsWith("/")) return target;
    return `${n}${anchor}`;
  };
  return text
    .replace(
      /(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
      (_all, a: string, t: string, b: string) => `${a}${fix(t)}${b}`,
    )
    .replace(/^(\s{0,3}\[[^\]\n]+\]:\s*)(\S+)/gm, (_all, a: string, t: string) => `${a}${fix(t)}`);
}

const FENCE_LANG: Record<string, string> = {
  ".yaml": "yaml",
  ".yml": "yaml",
  ".json": "json",
  ".toml": "toml",
  ".go": "go",
  ".ts": "ts",
  ".py": "python",
  ".sh": "sh",
  ".thrift": "thrift",
  ".proto": "proto",
};

const isMarkdown = (path: string) => /\.(?:md|markdown)$/i.test(path);

/**
 * One file's lines in a repo-read doc, under a heading naming its repo path: markdown without its front
 * matter and with its links made repo-relative; anything else in a code fence.
 */
export function fileLines(repo: string, commit: string, path: string, content: Buffer): string[] {
  const text = content.toString("utf8").replace(/\r\n/g, "\n");
  const head = `# ${repo}:${path} (at ${commit.slice(0, 12)})`;
  if (isMarkdown(path)) {
    const body = rewriteLinks(splitFrontMatter(text).body, path).replace(/^\n+/, "").replace(/\n+$/, "");
    return [head, "", ...body.split("\n")];
  }
  const lang = FENCE_LANG[posix.extname(path).toLowerCase()] ?? "";
  const body = text.replace(/\n+$/, "");
  const fence = body.includes("```") ? "~~~~" : "```";
  return [head, "", `${fence}${lang}`, ...body.split("\n"), fence];
}

/** A markdown file's own title and summary: its front matter's `title` and `description`, else its first heading. */
export function fileTitle(path: string, content: Buffer): { title?: string; summary?: string } {
  const text = content.toString("utf8");
  const { front, body } = isMarkdown(path) ? splitFrontMatter(text) : { body: "" };
  const one = (s: unknown, max: number) =>
    typeof s === "string" && s.trim() !== "" && !/[\r\n]/.test(s.trim()) ? s.trim().slice(0, max) : undefined;
  let title: string | undefined;
  let summary: string | undefined;
  if (front !== undefined) {
    title = one(/^title:\s*["']?(.*?)["']?\s*$/m.exec(front)?.[1], 120);
    summary = one(/^description:\s*["']?(.*?)["']?\s*$/m.exec(front)?.[1], 300);
  }
  title ??= one(/^#\s+(.+)$/m.exec(body)?.[1], 120);
  return { ...(title ? { title } : {}), ...(summary ? { summary } : {}) };
}
