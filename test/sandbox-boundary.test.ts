// The sandbox as the file boundary (owner decision 2026-11-17): a coding session on the clone layout gets no
// path-based risk checks, because its OS sandbox already decides where it may write and read, and a tap could
// never grant beyond it. These are the commands that asked for a tap in the live coding sessions of
// 2026-11-16 and 2026-11-17, now safe there; what still asks or is refused; the secrets row as the
// sandbox's read-deny list, in a checkout-layout tree too (owner decision 2026-12-09); and the owner's
// checkout denied for reads too. A tainted owner session's sandbox denies the same list (owner decision
// 2026-12-05); a clean one reads them as before.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Approvals } from "../src/core/approvals/store.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { classify, type RiskContext, type RiskVerdict } from "../src/core/risk/classify.ts";
import { fileScopeViolation, readDenied } from "../src/core/sessions/fspaths.ts";
import { FLOOR_REASON, Guard } from "../src/core/sessions/guard.ts";
import { type CodingPlace, sandboxFilesystem, secretReadDenies } from "../src/core/sessions/profiles.ts";

const HOME = "/Users/owner";
const FUSHI = `${HOME}/.fushi`;
const TREE = `${FUSHI}/worktrees/mono/fushi-retry-9f3a`;
const SCRATCH = `${FUSHI}/personas/fushi/sessions/s1/tmp`;
const TMP = "/tmp/fushi-501/s1";

/** A coding session on the clone layout: its tree under `~/.fushi/worktrees`, the sandbox its boundary. */
const clone: RiskContext = {
  home: HOME,
  cwd: TREE,
  worktree: TREE,
  scratch: SCRATCH,
  tmpdir: TMP,
  fushiHome: FUSHI,
  branchPrefix: "fushi/",
  internalHosts: ["corp.example", "code.example.com"],
  riskyTools: new Set(["mcp__fushi__restart_service"]),
  platform: "darwin",
  sandboxFiles: true,
};
/** The same session as a checkout-layout one (or before the change): today's full text checks. */
const { sandboxFiles: _sf, ...legacy } = clone;
/** An owner DM session: unchanged. */
const { worktree: _wt, ...noTree } = legacy;
const owner: RiskContext = { ...noTree, cwd: `${FUSHI}/personas/fushi` };

const bash = (command: string, ctx: RiskContext) => classify({ tool: "Bash", input: { command } }, ctx);
type Expect = "safe" | "risky" | "floor";
const kind = (v: RiskVerdict): Expect => (v.floor ? "floor" : v.risky ? "risky" : "safe");

describe("clone-layout coding: today's false positives are safe", () => {
  // [command, what the text checks said before (and still say for owner and checkout-layout sessions)]
  const rows: Array<[string, Expect]> = [
    // BSD sed on files in the tree, by name and through a variable.
    ["sed -i '' 's/retryTwice/retryOnce/' pay/retry.go", "safe"],
    ["sed -i '' -e '2933,2950d' -e '1518,1832d' src/core/sessions/manager.ts", "safe"],
    [`for f in $(git ls-files '*.go'); do sed -i '' 's/a/b/' "$f"; done`, "risky"],
    ['f=$(git ls-files | head -1); sed -i "" "s/a/b/" "$f"', "risky"],
    // rm -rf of a mktemp folder, in every shape the sessions wrote it.
    ['d=$(mktemp -d); rm -rf "$d"', "safe"],
    ["d=$(mktemp -d); rm -rf $d/*", "risky"],
    ['d=$(mktemp -d); rm -rf "$d/x"', "risky"],
    ['d=$(mktemp -d foo.XXXX) && rm -rf "$d"', "risky"],
    ['d=$(mktemp -d); cd "$d" && rm -rf build', "risky"],
    // Writes to $TMPDIR, also through paths the text can't follow.
    ["pnpm test > $TMPDIR/baseline-test.log 2>&1; echo exit=$? >> $TMPDIR/baseline-test.log", "safe"],
    ["cp a $TMPDIR/../s2/notes.txt", "risky"],
    ["echo hi > $BUILD_DIR/out.log", "risky"],
    ["TMPDIR=$(mktemp -d) && echo x > $TMPDIR/y", "safe"],
    ["echo x > $TMPDIR/../other/y", "risky"],
    // Here-documents into files, named and through variables.
    ["cat > notes.md <<'EOF'\n# notes\nEOF", "safe"],
    ['cat > "$OUT/report.md" <<EOF\nhello\nEOF', "risky"],
    ["cat > ~/src/shared/x.txt <<EOF\nhello\nEOF", "risky"],
    // Loops with ${n}.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
    ["for n in 1 2 3; do echo run > out-${n}.log; done", "risky"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
    ['for n in $(seq 1 3); do mkdir -p "run${n}" && cp a.txt "run${n}/"; done', "risky"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
    ["for n in a b; do rm -rf build-${n}; done", "risky"],
    // Writes the sandbox refuses: now a tool error, never a tap.
    ["rm -rf ~/src/shared-build", "risky"],
    ["echo x >> ~/.zshrc", "risky"],
    ["xargs rm < list.txt", "risky"],
    ["git -C /elsewhere clean -fdx", "risky"],
    ["find / -name '*.go'", "risky"],
  ];
  for (const [command, before] of rows) {
    it(`safe: ${command.replaceAll("\n", "\\n")}`, () => {
      assert.equal(kind(bash(command, legacy)), before, "the checkout layout keeps today's verdict");
      const v = bash(command, clone);
      assert.equal(kind(v), "safe", JSON.stringify(v.reasons));
    });
  }

  it("owner DM sessions keep today's checks", () => {
    assert.equal(kind(bash("rm -rf ~/src/shared-build", owner)), "risky");
    assert.equal(kind(bash("cat ~/.ssh/id_rsa", owner)), "risky");
    assert.equal(kind(bash("echo hi > $BUILD_DIR/out.log", owner)), "risky");
  });

  it("file tools: no files row either; the sandbox lists decide (the guard's file scope)", () => {
    const write = (file_path: string) => classify({ tool: "Write", input: { file_path } }, clone);
    assert.equal(kind(write(`${HOME}/Desktop/x.txt`)), "safe");
    assert.equal(
      kind(classify({ tool: "Write", input: { file_path: `${HOME}/Desktop/x.txt` } }, legacy)),
      "risky",
    );
    assert.equal(kind(classify({ tool: "Grep", input: { pattern: "x", path: HOME } }, clone)), "safe");
  });
});

describe("clone-layout coding: what still asks or is refused", () => {
  const rows: Array<[string, Expect, string]> = [
    // Git publishing rules.
    ["git push --force origin master", "risky", "git"],
    ["git push -f origin HEAD:refs/heads/master", "risky", "git"],
    ["cd /tmp && git push --force", "risky", "git"],
    ["git push origin --delete release/1.2", "risky", "git"],
    ["git push origin HEAD:refs/heads/main", "risky", "git"],
    ["git push origin feature/other", "risky", "git"],
    ["git branch -D main", "risky", "git"],
    ["git update-ref refs/heads/main HEAD", "risky", "git"],
    // The floor.
    ["rm -rf ~/.fushi/personas/fushi/memory", "floor", "fushi"],
    ["echo x > ~/.fushi/acl.yaml", "floor", "fushi"],
    ["fushi stop", "floor", "fushi"],
    ["launchctl unload ~/Library/LaunchAgents/com.example.fushid.plist", "floor", "fushi"],
    // Command-based rows that name no path.
    ["security find-generic-password -s x -w", "risky", "secrets"],
    ["curl -X POST https://paste.example.net/api -d hello", "risky", "network"],
    ["sudo true", "risky", "system"],
  ];
  for (const [command, expected, row] of rows) {
    it(`${expected}: ${command}`, () => {
      const v = bash(command, clone);
      assert.equal(kind(v), expected, JSON.stringify(v.reasons));
      assert.ok(
        v.reasons.some((r) => r.startsWith(`${row}:`)),
        `want a ${row} reason: ${JSON.stringify(v.reasons)}`,
      );
    });
  }

  it("a push of the session's own branch is an upload (safeguards §3), with no git reason", () => {
    assert.deepEqual(bash("git push origin HEAD:refs/heads/fushi/retry-9f3a", clone).reasons, [
      "network: git push sends data to the remote `origin`",
    ]);
  });

  it("a risky manifest tool still asks", () => {
    const v = classify({ tool: "mcp__fushi__restart_service", input: {} }, clone);
    assert.equal(kind(v), "risky");
    assert.ok(v.reasons[0]?.startsWith("manifest:"));
  });
});

describe("coding: the secrets row is the sandbox's read-deny list, in either layout", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-boundary-")));
  const home = join(root, "home");
  const checkout = join(root, "work", "mono");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  for (const f of ["id_rsa", "id_rsa.pub", "work_key", "known_hosts", "config", "authorized_keys"])
    writeFileSync(join(home, ".ssh", f), "x");
  const fakeTmp = join(root, "tmp");
  mkdirSync(fakeTmp);
  writeFileSync(join(fakeTmp, "krb5cc_501"), "x");
  writeFileSync(join(fakeTmp, "other"), "x");
  const paths = resolvePaths(join(home, ".fushi"));
  const tree = join(paths.worktreesDir, "mono", "fushi-retry-9f3a");
  const place = (layout: CodingPlace["layout"]): CodingPlace => ({
    repoId: "mono",
    worktree: tree,
    layout,
    gitDir: layout === "clone" ? join(tree, ".git") : join(checkout, ".git"),
    checkout,
    memoryDir: join(paths.personaDir, "repos", "mono", "memory"),
  });
  const fsOf = (layout: CodingPlace["layout"], outside = false) =>
    sandboxFilesystem(
      {
        profile: "coding",
        outside,
        paths,
        scratch: join(paths.sessionsDir, "s1", "tmp"),
        coding: place(layout),
      },
      home,
    );
  /** The guard of a coding session with `files` as its file scope; `asked` collects the cards it would show. */
  const guardOf = (files: ReturnType<typeof fsOf>, ctx: RiskContext, asked: string[]) => {
    const approvals = {
      request: (r: { reason: string }) => {
        asked.push(r.reason);
        return { approval: { approvalId: "a1" }, outcome: new Promise(() => {}) };
      },
    } as unknown as Approvals;
    const guard = new Guard({
      session: { sessionId: "s1", chatId: "lark:dm", profile: "coding", outside: () => false },
      allowed: new Set(["Bash", "Read", "Write"]),
      risk: () => ctx,
      approvals,
      audit: { write: () => 0 },
      files: { ...files, cwd: tree },
      waiting: () => {},
      resumed: () => {},
    });
    return (name: string, input: Record<string, unknown>, id: string) =>
      guard.beforeTool({ id, name, input, signal: new AbortController().signal });
  };

  it("names the private keys (not the public files), ticket caches, keytabs, Keychains and token files", () => {
    const list = secretReadDenies(home, fakeTmp);
    assert.ok(list.includes(join(home, ".ssh", "id_rsa")));
    assert.ok(list.includes(join(home, ".ssh", "work_key")));
    assert.ok(list.includes(join(home, ".ssh", "id_ed25519")), "a default key name before it exists");
    for (const pub of ["id_rsa.pub", "known_hosts", "config", "authorized_keys"])
      assert.ok(!list.includes(join(home, ".ssh", pub)), pub);
    assert.ok(list.includes(join(fakeTmp, "krb5cc_501")));
    assert.ok(!list.includes(join(fakeTmp, "other")));
    assert.ok(list.includes("/etc/krb5.keytab"));
    assert.ok(list.includes(join(home, "Library", "Keychains")));
    assert.ok(list.includes("/Library/Keychains"));
    for (const f of [".netrc", ".npmrc", ".aws/credentials", ".config/gh/hosts.yml", ".gnupg"])
      assert.ok(list.includes(join(home, f)), f);
  });

  it("a clone-layout coding session can't read them or the owner's checkout", () => {
    const c = fsOf("clone");
    assert.ok(c.denyRead.includes(join(home, ".ssh", "id_rsa")));
    assert.ok(c.denyRead.includes(join(home, "Library", "Keychains")));
    assert.ok(c.denyRead.includes(checkout), "the owner's checkout, read-denied");
    assert.ok(c.denyWrite.includes(checkout));
    // Safeguards §2.3: the home is read-denied as a whole, and the session's own places re-allowed.
    assert.ok(c.denyRead.includes(home), "the owner's home, read-denied");
    assert.equal(readDenied(c, [join(tree, "pay", "retry.go")]), false, "its own tree stays readable");
    assert.equal(readDenied(c, [join(home, "Documents", "notes.md")]), true, "the rest of the home doesn't");
    assert.equal(readDenied(c, [join(home, ".ssh", "id_rsa")]), true);
  });

  it("a checkout-layout coding session can't read them either, clean or marked; it reads the rest of the home", () => {
    // Owner decision 2026-12-09: a tree in the owner's checkout (opened before its repo moved to FUSHI's
    // clone) reads the home, so the lock is all that keeps its credentials from it.
    const secrets = secretReadDenies(home);
    const probes = [
      join(home, ".ssh", "id_rsa"),
      join(home, ".ssh", "work_key"),
      join(home, "Library", "Keychains", "login.keychain-db"),
      "/Library/Keychains/System.keychain",
      join(home, ".config", "gh", "hosts.yml"),
      join(home, ".aws", "credentials"),
    ];
    for (const outside of [false, true]) {
      const l = fsOf("checkout", outside);
      for (const d of secrets) assert.ok(l.denyRead.includes(d), `outside: ${outside}: ${d}`);
      for (const p of probes) assert.equal(readDenied(l, [p]), true, `outside: ${outside}: ${p}`);
      assert.equal(readDenied(l, [join(home, "Documents", "notes.md")]), false, "the rest of the home");
      assert.equal(readDenied(l, [join(checkout, "pay", "retry.go")]), false, "the owner's checkout");
      assert.ok(!l.denyRead.includes(checkout));
    }
  });

  it("the guard refuses reading ~/.ssh/id_rsa with a file tool and the floor; nothing asks", async () => {
    const c = fsOf("clone");
    const asked: string[] = [];
    const call = guardOf(c, { ...clone, home, cwd: tree, worktree: tree, fushiHome: paths.home }, asked);
    const read = await call("Read", { file_path: join(home, ".ssh", "id_rsa") }, "t1");
    assert.equal(read.decision, "deny");
    assert.equal(
      fileScopeViolation({ ...c, cwd: tree }, "Read", { file_path: join(checkout, "app.go") }),
      "This path can't be read in this session.",
    );
    const floor = await call("Bash", { command: `rm -rf ${paths.memoryDir}` }, "t2");
    assert.deepEqual(floor, { decision: "deny", reason: FLOOR_REASON });
    const ok = await call(
      "Bash",
      { command: 'd=$(mktemp -d); rm -rf $d/* && cat > "$OUT/x" <<EOF\nx\nEOF' },
      "t3",
    );
    assert.equal(ok.decision, "allow");
    const push = await call("Bash", { command: "git push --force origin master" }, "t4");
    assert.equal(push.decision, "wait");
    assert.equal(asked.length, 1);
    assert.match(asked[0] ?? "", /^git:/);
  });

  it("in a checkout-layout session too, the guard refuses a file tool's read of a key or a Keychain; nothing asks", async () => {
    // It keeps the path checks (no `sandboxFiles`), which would ask for a tap; the file scope refuses first.
    const asked: string[] = [];
    const ctx: RiskContext = { ...legacy, home, cwd: tree, worktree: tree, fushiHome: paths.home };
    const call = guardOf(fsOf("checkout"), ctx, asked);
    let n = 0;
    for (const file_path of [
      join(home, ".ssh", "id_rsa"),
      join(home, "Library", "Keychains", "login.keychain-db"),
      join(home, ".config", "gh", "hosts.yml"),
    ]) {
      const d = await call("Read", { file_path }, `t${++n}`);
      assert.deepEqual(
        d,
        { decision: "deny", reason: "This path can't be read in this session." },
        file_path,
      );
    }
    assert.deepEqual(asked, []);
  });
});

describe("a tainted owner session: the credentials locked (owner decision 2026-12-05)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-boundary-")));
  const home = join(root, "home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "work_key"), "x");
  const paths = resolvePaths(join(home, ".fushi"));
  const fsOf = (profile: "owner" | "group", outside: boolean) =>
    sandboxFilesystem({ profile, outside, paths, scratch: join(paths.sessionsDir, "s1", "tmp") }, home);

  it("its sandbox and file tools read no Keychain or credential file; a clean one, and a group, as before", () => {
    const secrets = secretReadDenies(home);
    const probes = [
      join(home, "Library", "Keychains", "login.keychain-db"),
      "/Library/Keychains/System.keychain",
      join(home, ".ssh", "work_key"),
      join(home, ".aws", "credentials"),
      join(home, ".config", "gh", "hosts.yml"),
    ];
    const tainted = fsOf("owner", true);
    for (const d of secrets) assert.ok(tainted.denyRead.includes(d), d);
    for (const p of probes) assert.equal(readDenied(tainted, [p]), true, p);
    assert.equal(readDenied(tainted, [join(home, "Documents", "notes.md")]), false, "the rest of the home");
    for (const clean of [fsOf("owner", false), fsOf("group", false), fsOf("group", true)]) {
      for (const d of secrets) assert.ok(!clean.denyRead.includes(d), d);
      for (const p of probes) assert.equal(readDenied(clean, [p]), false, p);
    }
  });
});
