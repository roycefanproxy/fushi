// A real temp git repo for the skills-and-packs tests: files committed with a fixed identity, no global or
// system config. Test-side git only (setup); fushid's own git goes through src/core/packs/git.ts.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnProcess } from "../../src/core/process/spawn.ts";

/**
 * A code host for the tests that is a bare repo in the test's temp dir: `codeHostRemote(path)` is a
 * `git@host:path` remote (so the registry treats it as a code host, never as a folder on this machine), and git
 * reaches it through an `insteadOf` rule: the test-side `git` here always carries it, fushid's git reads it
 * from the test home's `.gitconfig` (`codeHostGitconfig`).
 */
export const CODE_HOST = "git@code.test:";
export const codeHostRemote = (bare: string): string => `${CODE_HOST}${bare}`;
/** The `insteadOf` rule as environment config, for test-side git. */
export const CODE_HOST_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "url./.insteadOf",
  GIT_CONFIG_VALUE_0: `${CODE_HOST}/`,
};
/** Writes the test home's `.gitconfig` with the code host's `insteadOf` rule, for fushid's git. */
export function codeHostGitconfig(home: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), `[url "/"]\n\tinsteadOf = ${CODE_HOST}/\n`);
}

export async function git(args: string[], cwd?: string): Promise<string> {
  const r = await spawnProcess(["git", ...args], {
    env: { kind: "allowlist" },
    set: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...CODE_HOST_ENV,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    secrets: new Map(),
    ...(cwd ? { cwd } : {}),
    timeoutMs: 30_000,
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.text}`);
  return r.stdout.text.trim();
}

/** A file's text; `{ link }` a symlink; `{ exec }` an executable file. */
export type RepoFile = string | { link: string } | { exec: string } | null;

export class TempRepo {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async create(prefix = "fushi-src-"): Promise<TempRepo> {
    const dir = join(mkdtempSync(join(tmpdir(), prefix)), "repo");
    mkdirSync(dir, { recursive: true });
    await git(["init", "--quiet", "-b", "main"], dir);
    return new TempRepo(dir);
  }

  /** Writes (or removes, with null) the files, without committing. */
  write(files: Record<string, RepoFile>): void {
    for (const [path, f] of Object.entries(files)) {
      const abs = join(this.dir, path);
      rmSync(abs, { force: true, recursive: true });
      if (f === null) continue;
      mkdirSync(dirname(abs), { recursive: true });
      if (typeof f === "string") writeFileSync(abs, f);
      else if ("link" in f) symlinkSync(f.link, abs);
      else {
        writeFileSync(abs, f.exec);
        chmodSync(abs, 0o755);
      }
    }
  }

  /** Writes the files and commits them; the new commit. */
  async commit(files: Record<string, RepoFile>, message = "change"): Promise<string> {
    this.write(files);
    await git(["add", "-A"], this.dir);
    await git(["commit", "--quiet", "--allow-empty", "-m", message], this.dir);
    return git(["rev-parse", "HEAD"], this.dir);
  }

  get gitDir(): string {
    return join(this.dir, ".git");
  }
}

export const skill = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\n${body}\n`;
