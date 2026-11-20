// Real-path expansion of the sandbox lists and the file tools' scope (T7): on macOS `/tmp` is `/private/tmp`
// and the sandbox checks real paths, so every entry is emitted in both forms and file tools follow the same.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolvePaths } from "../src/core/config/load.ts";
import {
  expandPaths,
  type FileScope,
  fileScopeViolation,
  fileToolRules,
  pathForms,
  type RealPath,
  realPathOf,
} from "../src/core/sessions/fspaths.ts";
import { sandboxFilesystem } from "../src/core/sessions/profiles.ts";

/** A fake file system's symlinks: `link → target`; every other path exists as itself. */
const fakeReal =
  (links: Record<string, string>): RealPath =>
  (p) => {
    for (const [link, target] of Object.entries(links))
      if (p === link || p.startsWith(`${link}/`)) return `${target}${p.slice(link.length)}`;
    return p;
  };

describe("fspaths: real-path forms", () => {
  it("/tmp is also /private/tmp, /var also /private/var, whatever the platform says", () => {
    const none: RealPath = () => undefined;
    assert.deepEqual(pathForms("/tmp", none), ["/tmp", "/private/tmp"]);
    assert.deepEqual(pathForms("/tmp/fushi-test.txt", none), [
      "/tmp/fushi-test.txt",
      "/private/tmp/fushi-test.txt",
    ]);
    assert.deepEqual(pathForms("/var/folders/x/T/", none), ["/var/folders/x/T", "/private/var/folders/x/T"]);
    // Not a prefix match on the name: /tmpfoo is not inside /tmp.
    assert.deepEqual(pathForms("/tmpfoo", none), ["/tmpfoo"]);
  });

  it("TMPDIR gets its real path (under /private/var/folders on macOS)", () => {
    const t = tmpdir();
    const forms = pathForms(t);
    assert.ok(forms.includes(realpathSync(t)), forms.join(" "));
    if (process.platform === "darwin" && t.startsWith("/var/"))
      assert.ok(
        forms.some((f) => f.startsWith("/private/var/folders/")),
        forms.join(" "),
      );
  });

  it("a symlinked folder, real or not yet created below it, resolves to its target", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-fsp-")));
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, join(root, "link"));
    // macOS's /tmp, /var and /etc aliases are added on every platform: compare with them folded.
    const fold = (xs: string[]) => [
      ...new Set(xs.map((x) => x.replace(/^\/private\/(tmp|var|etc)(\/|$)/, "/$1$2"))),
    ];
    assert.deepEqual(fold(pathForms(join(root, "link"))), fold([join(root, "link"), target]));
    // The leaf doesn't exist: its nearest existing ancestor is resolved and the rest joined on.
    assert.equal(realPathOf(join(root, "link", "a", "b.txt")), join(target, "a", "b.txt"));
    // A fake one too.
    const real = fakeReal({ "/Users/o/work": "/Volumes/data/work" });
    assert.deepEqual(pathForms("/Users/o/work/x", real), ["/Users/o/work/x", "/Volumes/data/work/x"]);
  });

  it("expandPaths keeps every entry as configured, adds the other forms, de-duplicates", () => {
    const real = fakeReal({ "/tmp": "/private/tmp" });
    assert.deepEqual(expandPaths(["/Users/o", "/tmp", "/private/tmp", "/Users/o"], real), [
      "/Users/o",
      "/tmp",
      "/private/tmp",
    ]);
  });
});

describe("fspaths: permission rules and the file scope follow the sandbox lists", () => {
  const home = "/Users/o";
  const paths = resolvePaths(`${home}/fushi`);
  const scratch = `${paths.sessionsDir}/s1/tmp`;
  const real = fakeReal({ "/tmp": "/private/tmp", "/var": "/private/var", [`${home}/fushi`]: "/Volumes/f" });
  const owner = sandboxFilesystem(
    { profile: "owner", outside: false, paths, scratch, tmpdir: "/var/folders/ab/T/", realpath: real },
    home,
  );

  it("owner allowWrite (2026-11-18): scratch and the shell $TMPDIR, each in both forms; not the home, not /tmp or TMPDIR (safeguards §3)", () => {
    assert.deepEqual(owner.allowWrite, [
      scratch,
      `/Volumes/f/personas/fushi/sessions/s1/tmp`,
      `${home}/fushi/shell-tmp/s1`,
      "/Volumes/f/shell-tmp/s1",
    ]);
  });

  it("denyWrite and denyRead carry both forms; the deny rules are generated from exactly those lists", () => {
    assert.ok(owner.denyRead.includes(paths.secretsDir));
    assert.ok(owner.denyRead.includes("/Volumes/f/secrets"));
    assert.ok(owner.denyWrite.includes(paths.aclFile));
    // T16 Q3: the `fushi` shim the owner runs is FUSHI's own.
    assert.ok(owner.denyWrite.includes(`${home}/.local/bin/fushi`));
    assert.ok(owner.denyWrite.includes(`/Volumes/f/${paths.aclFile.slice(`${home}/fushi/`.length)}`));
    const rules = fileToolRules(owner);
    for (const p of owner.denyWrite) {
      assert.ok(rules.includes(`Edit(/${p})`), p);
      assert.ok(rules.includes(`Edit(/${p}/**)`), p);
    }
    for (const p of owner.denyRead) {
      assert.ok(rules.includes(`Read(/${p})`), p);
      assert.ok(rules.includes(`Read(/${p}/**)`), p);
    }
    assert.equal(rules.length, 2 * owner.denyWrite.length + 2 * owner.denyRead.length);
  });

  it("file tools: a write outside allowWrite or inside denyWrite is refused, by either form", () => {
    const scope: FileScope = { ...owner, cwd: home, realpath: real };
    const v = (tool: string, input: Record<string, unknown>) => fileScopeViolation(scope, tool, input);
    // Safeguards §3: no shared temp folder, by either form.
    assert.match(v("Write", { file_path: "/tmp/fushi-test.txt" }) ?? "", /outside the folders/);
    assert.match(v("Write", { file_path: "/private/tmp/fushi-test.txt" }) ?? "", /outside the folders/);
    assert.match(v("Write", { file_path: "/var/folders/ab/T/x" }) ?? "", /outside the folders/);
    assert.match(v("Edit", { file_path: `${home}/notes.md` }) ?? "", /outside the folders/, "not the home");
    assert.equal(v("Write", { file_path: `${scratch}/notes.md` }), undefined);
    assert.match(v("Write", { file_path: "/etc/hosts" }) ?? "", /outside the folders/);
    assert.match(v("NotebookEdit", { notebook_path: "/opt/x.ipynb" }) ?? "", /outside the folders/);
    assert.match(v("Edit", { file_path: paths.aclFile }) ?? "", /read-only/);
    assert.match(v("Edit", { file_path: "/Volumes/f/secrets/x" }) ?? "", /read-only/);
    assert.match(v("Read", { file_path: "/Volumes/f/secrets/x" }) ?? "", /can't be read/);
    assert.equal(v("Read", { file_path: "/etc/hosts" }), undefined);
    assert.equal(v("Bash", { command: "rm /etc/hosts" }), undefined, "Bash is the sandbox's");
  });

  it("file tools: a symlink inside an allowed folder pointing outside it is refused (the sandbox checks real paths)", () => {
    const s: FileScope = {
      allowWrite: expandPaths([home], fakeReal({ [`${home}/elsewhere`]: "/opt/elsewhere" })),
      denyWrite: [],
      denyRead: [],
      cwd: home,
      realpath: fakeReal({ [`${home}/elsewhere`]: "/opt/elsewhere" }),
    };
    assert.match(fileScopeViolation(s, "Write", { file_path: `${home}/elsewhere/x` }) ?? "", /outside/);
    assert.equal(fileScopeViolation(s, "Write", { file_path: `${home}/x` }), undefined);
  });

  it("coding: only its worktree, .git, scratch and repo memory; group: nowhere", () => {
    const coding = sandboxFilesystem(
      {
        profile: "coding",
        outside: false,
        paths,
        scratch,
        realpath: real,
        coding: {
          repoId: "r",
          layout: "checkout",
          worktree: "/src/r/.worktrees/w",
          gitDir: "/src/r/.git",
          checkout: "/src/r",
          memoryDir: `${paths.personaDir}/repos/r/memory`,
        },
      },
      home,
    );
    const scope: FileScope = { ...coding, cwd: "/src/r/.worktrees/w", realpath: real };
    assert.equal(fileScopeViolation(scope, "Write", { file_path: "src/a.ts" }), undefined);
    assert.match(fileScopeViolation(scope, "Write", { file_path: "/src/r/a.ts" }) ?? "", /outside/);
    assert.match(fileScopeViolation(scope, "Write", { file_path: "/tmp/x" }) ?? "", /outside/);
    const group = sandboxFilesystem(
      { profile: "group", outside: false, paths, scratch, realpath: real },
      home,
    );
    assert.deepEqual(group.allowWrite, []);
  });
});

describe("repo clones: the floor is the whole runtime home, but each session's own places (repo-clones.md §2.5)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-floor-")));
  const home = join(root, "u");
  const paths = resolvePaths(join(home, ".fushi"));
  const own = join(paths.sessionsDir, "s1", "tmp");
  const other = join(paths.sessionsDir, "s2", "tmp");
  const tree = join(paths.worktreesDir, "mono", "fushi-retry-1a2b");
  const otherTree = join(paths.worktreesDir, "mono", "fushi-other-3c4d");
  const memoryDir = join(paths.personaDir, "repos", "mono", "memory");
  const leftover = join(paths.home, "leftover");
  for (const d of [
    own,
    other,
    join(tree, ".git"),
    otherTree,
    memoryDir,
    join(paths.reposDir, "mono"),
    paths.appDir,
    leftover,
  ])
    mkdirSync(d, { recursive: true });
  const checkout = join(home, "work", "mono");
  const scope = (fs: ReturnType<typeof sandboxFilesystem>, cwd: string): FileScope => ({ ...fs, cwd });
  const write = (s: FileScope, p: string) => fileScopeViolation(s, "Write", { file_path: p });

  it("owner: its own scratch only; FUSHI's clones, the trees, other sessions' folders and the app are denied", () => {
    const owner = scope(
      sandboxFilesystem({ profile: "owner", outside: false, paths, scratch: own }, home),
      paths.personaDir,
    );
    assert.equal(write(owner, join(own, "x.txt")), undefined);
    // Not the home (2026-11-18). (This test's home may sit under /tmp, which owner sessions may write.)
    assert.ok(!owner.allowWrite.includes(home), "not the home (2026-11-18)");
    for (const p of [
      join(paths.reposDir, "mono", "config"),
      join(paths.reposDir, "new", "x"),
      join(tree, "a.go"),
      join(other, "x"),
      join(paths.appDir, "current"),
      // Anything there at the session's start, named or not; and every path FUSHI names, there or not yet.
      join(leftover, "x"),
      paths.reposFile,
    ])
      assert.match(write(owner, p) ?? "", /read-only/, p);
  });

  it("group: nothing; ~/.fushi/repos and ~/.fushi/worktrees on its floor", () => {
    const group = sandboxFilesystem({ profile: "group", outside: false, paths, scratch: own }, home);
    assert.deepEqual(group.allowWrite, []);
    for (const p of [paths.reposDir, paths.worktreesDir]) assert.ok(group.denyWrite.includes(p), p);
  });

  it("coding (clone layout): its tree with its own .git; never the clone, the checkout, other trees, or the tree's git setup", () => {
    const coding = sandboxFilesystem(
      {
        profile: "coding",
        outside: false,
        paths,
        scratch: own,
        coding: {
          repoId: "mono",
          layout: "clone",
          worktree: tree,
          gitDir: join(tree, ".git"),
          checkout,
          memoryDir,
        },
      },
      home,
    );
    const s = scope(coding, tree);
    for (const p of ["pay/retry.go", ".git/objects/ab/cd", ".git/refs/heads/fushi/retry", ".git/index"])
      assert.equal(write(s, join(tree, p)), undefined, p);
    assert.equal(write(s, join(memoryDir, "MEMORY.md")), undefined);
    for (const p of [
      join(tree, ".git", "config"),
      join(tree, ".git", "hooks", "pre-commit"),
      join(tree, ".git", "info", "attributes"),
      join(tree, ".git", "objects", "info", "alternates"),
      join(paths.reposDir, "mono", "objects", "pack", "x.pack"),
      join(checkout, "pay", "retry.go"),
      join(checkout, ".git", "config"),
    ])
      assert.match(write(s, p) ?? "", /read-only/, p);
    assert.ok(write(s, join(otherTree, "a.go")), "another session's tree");
    assert.ok(coding.denyWrite.includes(checkout));
    assert.ok(!coding.allowWrite.some((p) => p.startsWith(paths.reposDir)));
  });
});
