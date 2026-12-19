// A brief's scope and a repo's sensitive paths (clean writers step 3, src/core/workspace/scope.ts), and the
// push card's sensitive part (src/core/workspace/push-card.ts): pure, so checked here by table.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RepoEntry } from "../src/core/config/schema.ts";
import { fileDiff, sensitivePart } from "../src/core/workspace/push-card.ts";
import {
  DEFAULT_SENSITIVE,
  globCovers,
  globProblem,
  type PathChange,
  reviewPush,
  sensitiveGlobs,
  sensitiveWhy,
} from "../src/core/workspace/scope.ts";
import { type GitExec, objectId, Trees } from "../src/core/workspace/worktrees.ts";

const Z = "0".repeat(40);
const change = (path: string, o: Partial<PathChange> = {}): PathChange => ({
  path,
  oldMode: "100644",
  newMode: "100644",
  oldSha: "a".repeat(40),
  newSha: "b".repeat(40),
  status: "M",
  ...o,
});

describe("scope globs", () => {
  it("match as documented: `*` within a name, `**` any folders, a folder covers its contents; case-sensitive unless asked", () => {
    const table: Array<[string, string, boolean]> = [
      ["pay/**", "pay/retry.go", true],
      ["pay/**", "pay", true],
      ["pay/**", "payment/x.go", false],
      ["pay", "pay/a/b.go", true],
      ["pay/*.go", "pay/retry.go", true],
      ["pay/*.go", "pay/sub/retry.go", false],
      ["**/retry.go", "retry.go", true],
      ["**/retry.go", "a/b/retry.go", true],
      ["**/retry.go", "a/xretry.go", false],
      ["a/**/b", "a/b", true],
      ["a/**/b", "a/x/y/b", true],
      ["a?c", "abc", true],
      ["a?c", "a/c", false],
      ["a.b", "aXb", false],
      ["pay/**", "Pay/retry.go", false],
    ];
    for (const [g, p, want] of table) assert.equal(globCovers(g, p), want, `${g} ${p}`);
    // A glob with a wildcard in its last part covers no folder's contents: `**\/*.md` isn't a folder named `x.md`.
    assert.equal(globCovers("**/*.md", "notes.md/run.go"), false);
    assert.equal(globCovers("docs/*", "docs/a/b.md"), false);
    assert.equal(globCovers("docs/**", "docs/a/b.md"), true);
    assert.equal(globCovers("pay/**", "Pay/retry.go", { nocase: true }), true);
  });

  it("refuse traversal, absolute paths, magic and .git", () => {
    for (const g of [
      "",
      "/etc",
      "../x",
      "a/../b",
      "a/./b",
      "a//b",
      "a/",
      "a\\b",
      "{a,b}",
      "[ab]",
      "!x",
      "a**",
      ".git/config",
      "x\ny",
    ])
      assert.ok(globProblem(g), JSON.stringify(g));
    for (const g of ["pay/**", "**/*.go", "src/a?.ts", ".github/workflows/ci.yml"])
      assert.equal(globProblem(g), undefined, g);
    // repos.yaml `sensitive` takes the same language.
    const base = { id: "x", remote: "git@host:x.git", defaultBranch: "main", allow: "code" };
    assert.equal(RepoEntry.safeParse({ ...base, sensitive: ["deploy/**"] }).success, true);
    assert.equal(RepoEntry.safeParse({ ...base, sensitive: ["../secrets"] }).success, false);
  });
});

describe("sensitive paths", () => {
  it("the defaults apply with no list of the repo's: manifests and lock files, CI and build, auth and secrets, agent files, FUSHI's own; ignoring case", () => {
    const d = sensitiveGlobs({});
    const cases: Array<[string, RegExp]> = [
      ["package.json", /dependency manifests/],
      ["web/pnpm-lock.yaml", /dependency manifests/],
      ["go.sum", /dependency manifests/],
      ["svc/Cargo.lock", /dependency manifests/],
      [".github/workflows/ci.yml", /CI and build config/],
      ["Makefile", /CI and build config/],
      ["deploy/Dockerfile.prod", /CI and build config/],
      ["src/.gitattributes", /CI and build config/],
      ["src/auth/session.go", /auth and secrets code/],
      ["lib/oauth_client.ts", /auth and secrets code/],
      ["config/.env.local", /auth and secrets code/],
      ["AGENTS.md", /agent instruction files/],
      ["docs/CLAUDE.md", /agent instruction files/],
      [".claude", /agent instruction files/],
      [".claude/settings.json", /agent instruction files/],
      ["skills/deploy/SKILL.md", /agent instruction files/],
      ["tools/.fushi/memory.md", /FUSHI's own files/],
      ["Package.JSON", /dependency manifests/],
      [".GitHub/workflows/x.yml", /CI and build config/],
    ];
    for (const [p, why] of cases) assert.match(sensitiveWhy(change(p), d) ?? "(none)", why, p);
    for (const p of ["pay/retry.go", "README.md", "docs/guide.md"])
      assert.equal(sensitiveWhy(change(p), d), undefined, p);
    // A Kelvin sign macOS reads as `k`: `pacKage.json` is `package.json` on a Mac's disk.
    assert.match(sensitiveWhy(change("pac\u212Aage.json"), d) ?? "", /dependency manifests/);
    assert.ok(Object.values(DEFAULT_SENSITIVE).every((gs) => gs.every((g) => globProblem(g) === undefined)));
  });

  it("a repo's own list and its skills folder add to the defaults; a symlink or submodule is sensitive anywhere", () => {
    const d = sensitiveGlobs({ sensitive: ["deploy/**"], skillsDir: "agent/skills" });
    assert.match(sensitiveWhy(change("deploy/run.sh"), d) ?? "", /the repo's own sensitive list/);
    assert.match(sensitiveWhy(change("agent/skills/x.md"), d) ?? "", /the repo's skills folder/);
    assert.match(sensitiveWhy(change("package.json"), d) ?? "", /dependency manifests/, "the defaults stay");
    assert.equal(sensitiveWhy(change("pay/x", { newMode: "120000" }), d), "a symlink");
    assert.equal(
      sensitiveWhy(change("vendor/lib", { oldMode: "160000", newMode: "160000" }), d),
      "a submodule",
    );
  });
});

describe("a push's review", () => {
  it("scope covers the net diff and every commit; a rename is its two paths; sensitive net changes and history-only ones apart", () => {
    const d = sensitiveGlobs({});
    const net = [
      change("pay/a.go", { status: "D" }),
      change("lib/a.go", { status: "A" }),
      change("pay/package.json"),
    ];
    const history = [...net, change("ops/x.sh"), change("go.mod")];
    const r = reviewPush(net, history, ["pay/**"], d);
    assert.deepEqual(r.outside, ["go.mod", "lib/a.go", "ops/x.sh"]);
    assert.deepEqual(
      r.sensitive.map((c) => c.path),
      ["pay/package.json"],
    );
    assert.deepEqual(r.historyOnly, ["go.mod"]);
  });
});

describe("the push card's sensitive part", () => {
  it("shows every changed line exactly: a CR, trailing spaces, the final newline; a binary file says so", () => {
    const c = { ...change("package.json"), why: "x" };
    const lines = fileDiff(c, Buffer.from('{\n  "a": 1\n}\n'), Buffer.from('{\n  "a": 1 \r\n}'));
    assert.deepEqual(lines.slice(1), [
      "```",
      "@@ line 2",
      '-  "a": 1',
      '+  "a": 1 \\u{D}',
      "\\ the final newline is removed",
      "```",
    ]);
    const bin = fileDiff(c, Buffer.from([0, 1, 2]), Buffer.from([0, 1, 3]));
    assert.match(bin.at(-1) ?? "", /^not text: 3 → 3 bytes/);
    const added = fileDiff(
      { ...c, status: "A", oldSha: Z, oldMode: "000000" },
      undefined,
      Buffer.from("x\n"),
    );
    assert.deepEqual(added.slice(1), ["```", "@@ line 1", "+x", "```"]);
  });

  it("a diff too long for the card goes whole to a file; the card names it and shows only a marked first part", () => {
    const c = { ...change("yarn.lock"), why: "dependency manifests and lock files" };
    const after = Buffer.from(Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n"));
    const blobs = new Map([
      [c.oldSha, Buffer.from("")],
      [c.newSha, after],
    ]);
    const none = sensitivePart([c], blobs, { reviewsDir: undefined, fileName: "w-x" });
    assert.equal(none.ok, false, "never cut silently");
    const dir = `${process.env.TMPDIR ?? "/tmp"}/fushi-scope-${process.pid}`;
    const p = sensitivePart([c], blobs, { reviewsDir: dir, fileName: "w-x" });
    assert.ok(p.ok && p.file);
    assert.match(p.text, /The whole diff is \d+ lines .* It is in `.*w-x\.diff` on this Mac/);
    assert.ok(p.text.length < 6_000);
  });

  it("an object's ID is git's: the card's blobs are checked against it", () => {
    // `printf 'package pay\\n' | git hash-object --stdin`
    assert.equal(
      objectId("blob", Buffer.from("package pay\n"), 40),
      "5bd56406ac7f41592ff4fd8957af89b53b458358",
    );
    assert.notEqual(
      objectId("blob", Buffer.from("package pay \n"), 40),
      "5bd56406ac7f41592ff4fd8957af89b53b458358",
    );
  });

  it("the review reads objects from FUSHI's clone first, checks every one against its ID, and refuses one that doesn't match", async () => {
    const base = "1".repeat(40);
    const tip = "2".repeat(40);
    const runs: Array<{ args: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
    // A git whose object store lies: the tip's commit object holds other content than its ID says.
    const lying: GitExec = async (args, r) => {
      runs.push({ args, ...(r.env ? { env: r.env } : {}) });
      const cmd = args.find((a) => ["rev-list", "cat-file", "diff", "log"].includes(a));
      if (cmd === "rev-list" && args.includes("--count")) return { code: 0, stdout: "1\n", stderr: "" };
      if (cmd === "rev-list") return { code: 0, stdout: `${tip}\n`, stderr: "" };
      if (cmd === "cat-file") {
        const body = "tree 0000\n\nharmless\n";
        const bytes = Buffer.from(`${tip} commit ${body.length}\n${body}\n`);
        return { code: 0, stdout: bytes.toString(), stderr: "", bytes };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const trees = new Trees({ git: lying });
    const r = await trees.reviewPush({
      gitDir: "/fushi/repos/mono",
      treeObjects: "/tree/.git/objects",
      base,
      tip,
    });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /doesn't match its ID/);
    assert.ok(!runs.some((x) => x.args.includes("diff")), "no diff is read from a store that lied");
    const first = runs[0];
    assert.ok(first?.args.includes("--git-dir=/fushi/repos/mono"));
    assert.ok(
      first?.args.includes("core.commitGraph=false") && first.args.includes("core.multiPackIndex=false"),
    );
    assert.equal(first?.env?.GIT_ALTERNATE_OBJECT_DIRECTORIES, "/tree/.git/objects");
    assert.equal(first?.env?.GIT_NO_REPLACE_OBJECTS, "1");
  });
});
