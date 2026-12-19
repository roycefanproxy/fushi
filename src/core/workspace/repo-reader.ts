// The repo as FUSHI's brief writer reads it (clean writers step 3, src/core/approvals/brief-writer.ts): git
// objects at one commit of FUSHI's clone, never a checkout, so no filter, hook or attribute of the repo's
// runs. Every command carries the read hardening (no pager, signature or alternates program), no transport,
// and literal paths.

import type { RepoReader } from "../approvals/brief-writer.ts";
import { READ_MAX_BYTES, SEARCH_MAX_LINES } from "../approvals/brief-writer.ts";
import { NO_TRANSPORT, READ_SAFE } from "../process/git-safe.ts";
import type { GitExec } from "./worktrees.ts";

const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
const DOCS_MAX_BYTES = 64 * 1024;
const PATHS_MAX = 200_000;

/** A reader of `gitDir` (FUSHI's clone) at `commit`. */
export function gitRepoReader(git: GitExec, gitDir: string, commit: string): RepoReader {
  const run = (args: readonly string[], maxBytes = 4 * 1024 * 1024, binary = false) =>
    git([...READ_SAFE, "--literal-pathspecs", `--git-dir=${gitDir}`, ...args], {
      timeoutMs: 60_000,
      env: { ...NO_TRANSPORT, GIT_NO_REPLACE_OBJECTS: "1" },
      maxBytes,
      ...(binary ? { binary: true } : {}),
    });
  /** `ls-tree -z` entries: mode, type, sha, path. */
  const lsTree = async (args: readonly string[]) => {
    const r = await run(["ls-tree", "-z", "--full-tree", ...args], 32 * 1024 * 1024);
    if (r.code !== 0 || r.truncated) return undefined;
    return r.stdout
      .split("\0")
      .filter((l) => l !== "")
      .flatMap((l) => {
        const m = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t(.*)$/s.exec(l);
        return m
          ? [{ mode: m[1] as string, type: m[2] as string, sha: m[3] as string, path: m[4] as string }]
          : [];
      });
  };
  const blob = async (sha: string, max: number) => {
    const r = await run(["cat-file", "blob", sha], max, true);
    if (r.code !== 0 && !r.truncated) return undefined;
    return { bytes: r.bytes ?? Buffer.from(r.stdout), cut: r.truncated === true };
  };
  return {
    commit,
    async list(dir) {
      const entries = await lsTree(dir === "" ? [commit] : [commit, `${dir}/`]);
      if (!entries || (dir !== "" && entries.length === 0)) return undefined;
      const prefix = dir === "" ? "" : `${dir}/`;
      return entries
        .filter((e) => e.path.startsWith(prefix))
        .map((e) => ({
          name: e.path.slice(prefix.length),
          kind:
            e.type === "tree"
              ? ("dir" as const)
              : e.type === "commit"
                ? ("submodule" as const)
                : e.mode === "120000"
                  ? ("link" as const)
                  : ("file" as const),
        }));
    },
    async read(path) {
      const e = (await lsTree([commit, path]))?.find((x) => x.path === path);
      if (e?.type !== "blob") return { missing: true };
      const b = await blob(e.sha, READ_MAX_BYTES);
      if (!b) return { missing: true };
      if (b.bytes.includes(0)) return { binary: true, bytes: b.bytes.length };
      return { text: b.bytes.toString("utf8"), cut: b.cut };
    },
    async search(text, dir) {
      const r = await run(
        [
          "grep",
          "--no-textconv",
          "-I",
          "-n",
          "-F",
          "--no-color",
          "-e",
          text,
          commit,
          ...(dir ? ["--", dir] : []),
        ],
        256 * 1024,
      );
      // 1: nothing found.
      if (r.code !== 0 && r.code !== 1 && !r.truncated) return { lines: [], more: false };
      const lines = r.stdout
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => (l.startsWith(`${commit}:`) ? l.slice(commit.length + 1) : l));
      const more = r.truncated === true || lines.length > SEARCH_MAX_LINES;
      return { lines: lines.slice(0, SEARCH_MAX_LINES).map((l) => l.slice(0, 400)), more };
    },
    async paths() {
      const r = await run(["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit], 32 * 1024 * 1024);
      if (r.code !== 0) return [];
      return r.stdout
        .split("\0")
        .filter((l) => l !== "")
        .slice(0, PATHS_MAX);
    },
    async docs() {
      const top = (await lsTree([commit, ...INSTRUCTION_FILES])) ?? [];
      const parts: string[] = [];
      for (const name of INSTRUCTION_FILES) {
        const e = top.find((x) => x.path === name);
        if (e?.type !== "blob" || e.mode === "120000") continue;
        const b = await blob(e.sha, DOCS_MAX_BYTES);
        if (!b || b.bytes.includes(0)) continue;
        parts.push(`# ${name} (the repo's, at ${commit.slice(0, 12)})\n\n${b.bytes.toString("utf8").trim()}`);
      }
      return parts.join("\n\n");
    },
    async onDefault(rev) {
      if (!/^[0-9a-f]{7,64}$/.test(rev)) return false;
      const r = await run(["merge-base", "--is-ancestor", rev, commit], 4096);
      return r.code === 0;
    },
  };
}
