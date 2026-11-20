// The goldens' guard (tools/golden-guard.sh, CI's lint job): a change under test/golden/ fails without the
// `golden-update` label and passes with it; any other change passes. Run against a temp repo.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { git } from "./support/gitrepo.ts";

const GUARD = join(import.meta.dirname, "..", "tools", "golden-guard.sh");

/** A repo whose first commit has a golden; returns it and that commit. */
async function repo(): Promise<{ dir: string; base: string }> {
  const dir = mkdtempSync(join(tmpdir(), "fushi-golden-guard-"));
  await git(["init", "-q", "-b", "main", dir]);
  mkdirSync(join(dir, "test", "golden"), { recursive: true });
  writeFileSync(join(dir, "test", "golden", "a.json"), "{}\n");
  writeFileSync(join(dir, "README.md"), "x\n");
  await git(["-C", dir, "add", "."]);
  await git(["-C", dir, "commit", "-qm", "base"]);
  return { dir, base: await git(["-C", dir, "rev-parse", "HEAD"]) };
}

async function commit(dir: string, file: string, text: string): Promise<void> {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
  await git(["-C", dir, "add", "-A"]);
  await git(["-C", dir, "commit", "-qm", file]);
}

const guard = (dir: string, base: string, label?: boolean) =>
  spawnProcess(["/bin/sh", GUARD, base], {
    env: { kind: "allowlist" },
    secrets: new Map(),
    set: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...(label ? { GOLDEN_UPDATE: "true" } : {}),
    },
    cwd: dir,
    timeoutMs: 30_000,
  });

describe("the goldens' guard", { concurrency: 4 }, () => {
  it("passes a PR that changes nothing under test/golden/", async () => {
    const { dir, base } = await repo();
    await commit(dir, "README.md", "y\n");
    const r = await guard(dir, base);
    assert.equal(r.exitCode, 0, r.stdout.text);
    assert.match(r.stdout.text, /nothing under test\/golden\/ changed/);
  });

  it("fails a PR that changes, adds or removes a golden, naming the files", async () => {
    for (const change of ["edit", "add", "remove"] as const) {
      const { dir, base } = await repo();
      if (change === "edit") await commit(dir, "test/golden/a.json", "{ }\n");
      if (change === "add") await commit(dir, "test/golden/sub/b.sb", "(version 1)\n");
      if (change === "remove") {
        await git(["-C", dir, "rm", "-q", "test/golden/a.json"]);
        await git(["-C", dir, "commit", "-qm", "rm"]);
      }
      const r = await guard(dir, base);
      assert.equal(r.exitCode, 1, change);
      assert.match(r.stdout.text, /changed: test\/golden\//, change);
      assert.match(r.stdout.text, /label the PR golden-update/, change);
    }
  });

  it("passes it with the golden-update label", async () => {
    const { dir, base } = await repo();
    await commit(dir, "test/golden/a.json", "{ }\n");
    const r = await guard(dir, base, true);
    assert.equal(r.exitCode, 0, r.stdout.text);
    assert.match(r.stdout.text, /golden-update label/);
  });
});
