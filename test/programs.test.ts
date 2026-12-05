// The programs fushid runs itself, outside any sandbox, are resolved to an absolute path once, not looked
// up on the PATH at each run (src/core/process/programs.ts): a program written later into a folder earlier
// on the PATH isn't the one that runs. Each caller given a PATH (git for clones and worktrees, the skill
// sources' git, the owner's shell by name) is checked with a fake program; the risk check's git and the
// release's tar resolve on fushid's own PATH through the same function.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { realSourceGit } from "../src/core/packs/git.ts";
import { onPath, program, resolvedProgram } from "../src/core/process/programs.ts";
import { ShellEnv } from "../src/core/process/shellenv.ts";
import { spawnGit } from "../src/core/workspace/worktrees.ts";

/** Two PATH folders, `late` (on the PATH first) empty, `early`… holding a fake `name` that prints `first`. */
function world(name: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-programs-")));
  const first = join(root, "first");
  const later = join(root, "later");
  mkdirSync(first);
  mkdirSync(later);
  const fake = (dir: string, says: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\necho ${says}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  // `later` comes first on the PATH, but is empty when the program is resolved.
  const path = `${later}:${first}:/usr/bin:/bin`;
  return { root, first, later, path, fake };
}

describe("a program fushid runs itself is resolved once, not on the PATH at each run", () => {
  it("onPath finds the first executable file, as named there; resolvedProgram keeps it", () => {
    const w = world("acme-tool");
    assert.equal(onPath("acme-tool", w.path), undefined);
    assert.equal(resolvedProgram("acme-tool", w.path), undefined, "not found: nothing kept");
    const f = w.fake(w.first, "first");
    writeFileSync(join(w.later, "acme-tool"), "not executable\n");
    assert.equal(onPath("acme-tool", w.path), f, "a file that isn't executable is passed over");
    assert.equal(resolvedProgram("acme-tool", w.path), f);
    // Written later, earlier on the PATH: not the one fushid runs.
    w.fake(w.later, "planted");
    assert.equal(onPath("acme-tool", w.path), join(w.later, "acme-tool"));
    assert.equal(resolvedProgram("acme-tool", w.path), f);
    assert.equal(program("acme-tool", w.path), f);
    assert.equal(program("/usr/bin/true", w.path), "/usr/bin/true", "a path is itself");
    assert.equal(program("no-such-acme", w.path), "no-such-acme", "none found: the name (the spawn fails)");
  });

  it("git for clones and worktrees, and the skill sources' git: resolved as the runner is made", async () => {
    const w = world("git");
    w.fake(w.first, "first");
    const exec = spawnGit({ secrets: () => new Map(), baseEnv: { PATH: w.path } });
    const source = realSourceGit({ secrets: () => new Map(), baseEnv: { PATH: w.path } });
    w.fake(w.later, "planted");
    const r = await exec(["--version"], { timeoutMs: 10_000 });
    assert.equal(r.stdout.trim(), "first");
    assert.equal(await source.shortstat("/x.git", "a", "b"), "first");
  });

  it("the owner's shell named by name: resolved once on fushid's PATH", () => {
    const w = world("acmesh");
    const f = w.fake(w.first, "first");
    const env = new ShellEnv({
      config: () => ({ shell: "acmesh", env: { include: [], exclude: [] } }),
      secrets: () => new Map(),
      neverPassed: [],
      baseEnv: { PATH: w.path },
    });
    assert.equal(env.shell(), f);
    w.fake(w.later, "planted");
    assert.equal(env.shell(), f);
  });
});
