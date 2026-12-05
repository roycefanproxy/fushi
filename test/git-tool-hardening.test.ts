// The typed code tools (packs/git/tools.yaml) run git on a registered repo's .git. A repo's config can name
// programs git runs during a read: a signature program for `log`, an SSH command for a partial clone's fetch
// of a missing object. The runner hardens every `git` manifest command (src/core/process/git-safe.ts), so
// none of them runs. Each case plants such a config with a harmless marker (a file in the test's temp dir).
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  GIT_READ_COMMANDS,
  GIT_REFUSED_GLOBALS,
  GIT_REFUSED_OPTIONS,
  parseToolsYaml,
  type RunnerSandbox,
  type RunOptions,
  type RunRecord,
  runTool,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { loadPacks } from "../src/core/packs/index.ts";
import { hardenGit, NO_TRANSPORT, READ_SAFE } from "../src/core/process/git-safe.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { git } from "./support/gitrepo.ts";
import { HOMES } from "./support/homes.ts";
import { BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";
import { migratedRegistry } from "./support/registry.ts";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const pack = parseToolsYaml(readFileSync(join(root, "packs/git/tools.yaml"), "utf8"));
const tool = (name: string): ToolSpec => {
  const t = pack.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

/** A pass-through runner sandbox: the hardening under test is the runner's, on every platform. */
const OPEN: RunnerSandbox = {
  kind: "test",
  prepare: async (argv) => ({ argv: [...argv], env: {}, finish: async () => ({ denied: [] }) }),
};

/** A temp dir, an empty HOME (no global git config), and a script that writes `marker` when run. */
function place() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-gittool-")));
  const home = join(dir, "home");
  mkdirSync(home);
  const marker = join(dir, "MARKER");
  const script = join(dir, "mark.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(script, 0o755);
  return { dir, home, marker, script, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function options(p: ReturnType<typeof place>, gitDir: string, over: Partial<RunOptions> = {}): RunOptions {
  return {
    repos: { repos: [{ id: "demo", gitDir }] },
    secrets: new Map(),
    homes: HOMES,
    ownerPath: undefined,
    audit: new AuditLog(migratedRegistry(join(p.dir, "registry.db"))),
    actor: "session:test",
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: p.home, LANG: "C", TZ: "UTC" },
    sandbox: OPEN,
    ...over,
  };
}

/** A commit object with a (bogus) signature header: `log` with `log.showSignature` hands it to gpg.program. */
async function signedCommit(repo: string, file: string, text: string): Promise<string> {
  writeFileSync(join(repo, file), text);
  await git(["-C", repo, "add", file]);
  const tree = await git(["-C", repo, "write-tree"]);
  const parent = await git(["-C", repo, "rev-parse", "HEAD"]);
  const now = Math.floor(Date.now() / 1000);
  const body =
    `tree ${tree}\nparent ${parent}\nauthor t <t@example.com> ${now} +0000\ncommitter t <t@example.com> ${now} +0000\n` +
    "gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned change\n";
  const objectFile = join(repo, "..", "commit.txt");
  writeFileSync(objectFile, body);
  const sha = await git(["-C", repo, "hash-object", "-t", "commit", "-w", objectFile]);
  await git(["-C", repo, "update-ref", "refs/heads/main", sha]);
  return sha;
}

describe("the code tools run git with the repo's config made inert", () => {
  it("code_history: log.showSignature with a gpg.program never runs the program", async () => {
    const p = place();
    try {
      const repo = join(p.dir, "repo");
      await git(["init", "-q", "-b", "main", repo]);
      writeFileSync(join(repo, "app.ts"), "one\n");
      await git(["-C", repo, "add", "."]);
      await git(["-C", repo, "commit", "-qm", "first"]);
      const sha = await signedCommit(repo, "app.ts", "two\n");
      await git(["-C", repo, "config", "log.showSignature", "true"]);
      await git(["-C", repo, "config", "gpg.program", p.script]);
      // The planted config does run the program for a plain `git log` (the hole this closes).
      await git(["--git-dir", join(repo, ".git"), "log", "--format=%H", sha, "--", "app.ts"]);
      assert.ok(existsSync(p.marker), "the crafted config runs its program under plain git");
      rmSync(p.marker);

      const r = await runTool(
        tool("code_history"),
        { repo: "demo", commit: sha, path: "app.ts" },
        options(p, join(repo, ".git")),
      );
      assert.equal(r.outcome, "ok", r.reason ?? "");
      assert.match(r.text, new RegExp(`^${sha} \\d{4}-\\d{2}-\\d{2} signed change$`, "m"));
      assert.ok(!existsSync(p.marker), "code_history ran the repo's gpg.program");
    } finally {
      p.done();
    }
  });

  it("code_read: a partial clone's missing object never fetches, so its core.sshCommand never runs", async () => {
    const p = place();
    try {
      const repo = join(p.dir, "repo");
      await git(["init", "-q", "-b", "main", repo]);
      writeFileSync(join(repo, "app.ts"), "a blob that goes missing\n");
      await git(["-C", repo, "add", "."]);
      await git(["-C", repo, "commit", "-qm", "first"]);
      const sha = await git(["-C", repo, "rev-parse", "HEAD"]);
      const blob = await git(["-C", repo, "rev-parse", "HEAD:app.ts"]);
      rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      for (const [k, v] of [
        ["extensions.partialClone", "origin"],
        ["remote.origin.url", "ssh://code.example.invalid/demo.git"],
        ["remote.origin.promisor", "true"],
        ["core.sshCommand", p.script],
      ] as const)
        await git(["-C", repo, "config", k, v]);
      // Plain git fetches the missing blob, running the planted SSH command.
      await assert.rejects(git(["--git-dir", join(repo, ".git"), "show", `${sha}:app.ts`]));
      assert.ok(existsSync(p.marker), "the crafted config runs its SSH command under plain git");
      rmSync(p.marker);

      const r = await runTool(
        tool("code_read"),
        { repo: "demo", commit: sha, path: "app.ts" },
        options(p, join(repo, ".git")),
      );
      assert.equal(r.outcome, "failed", "the blob is missing");
      assert.ok(!existsSync(p.marker), "code_read ran the repo's core.sshCommand");
    } finally {
      p.done();
    }
  });

  it("the hardening is the runner's: recorded and audited argv stay the manifest's own", async () => {
    const p = place();
    try {
      const repo = join(p.dir, "repo");
      await git(["init", "-q", "-b", "main", repo]);
      writeFileSync(join(repo, "app.ts"), "x\n");
      await git(["-C", repo, "add", "."]);
      await git(["-C", repo, "commit", "-qm", "first"]);
      const sha = await git(["-C", repo, "rev-parse", "HEAD"]);
      const records: RunRecord[] = [];
      const r = await runTool(
        tool("code_read"),
        { repo: "demo", commit: sha, path: "app.ts" },
        options(p, join(repo, ".git"), { record: (x) => records.push(x) }),
      );
      assert.equal(r.text, "x\n");
      assert.deepEqual(records[0]?.argv, [
        "git",
        `--git-dir=${join(repo, ".git")}`,
        "show",
        "--no-textconv",
        `${sha}:app.ts`,
      ]);
    } finally {
      p.done();
    }
  });
});

describe("hardenGit: what the runner adds to a git command", () => {
  it("the read hardening after `git`, the command's switches after it, no transport without hosts", () => {
    const h = hardenGit(["git", "--git-dir=/r/.git", "log", "--no-color", "abc", "--", "p"], []);
    assert.deepEqual(h.argv, [
      "git",
      ...READ_SAFE,
      "--git-dir=/r/.git",
      "log",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "abc",
      "--",
      "p",
    ]);
    assert.deepEqual(h.env, NO_TRANSPORT);
    for (const flag of [
      "--no-pager",
      "core.hooksPath=/dev/null",
      "core.fsmonitor=false",
      "protocol.ext.allow=never",
      "core.pager=cat",
      "log.showSignature=false",
      "gpg.program=/usr/bin/false",
      "gpg.openpgp.program=/usr/bin/false",
      "gpg.x509.program=/usr/bin/false",
      "gpg.ssh.program=/usr/bin/false",
      "gpg.ssh.defaultKeyCommand=/usr/bin/false",
      "core.alternateRefsCommand=true",
    ])
      assert.ok(READ_SAFE.includes(flag), flag);
  });

  it("finds the command past valued global options; grep and show get theirs; a tool with hosts keeps its transport", () => {
    assert.deepEqual(
      hardenGit(["/usr/bin/git", "-C", "/r", "-c", "a.b=c", "grep", "-e", "x"], ["host.example"]),
      {
        argv: ["/usr/bin/git", ...READ_SAFE, "-C", "/r", "-c", "a.b=c", "grep", "--no-textconv", "-e", "x"],
        env: {},
      },
    );
    assert.deepEqual(hardenGit(["git", "show", "c:p"], []).argv.slice(-5), [
      "show",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "c:p",
    ]);
    assert.deepEqual(hardenGit(["git", "for-each-ref", "refs/x"], []).argv, [
      "git",
      ...READ_SAFE,
      "for-each-ref",
      "refs/x",
    ]);
    assert.deepEqual(hardenGit(["printf", "%s", "git"], []), { argv: ["printf", "%s", "git"], env: {} });
  });

  it("a program named GIT is git too (macOS finds it on a case-insensitive disk)", () => {
    assert.deepEqual(hardenGit(["/usr/bin/GIT", "--git-dir=/r", "log"], []).argv.slice(0, 2), [
      "/usr/bin/GIT",
      ...READ_SAFE.slice(0, 1),
    ]);
  });
});

/** A pack `acme` with one tool running `command` (a YAML flow list) on a registered repo. */
function gitPack(command: string): string {
  const home = tempPacks();
  writePack(home, "acme", {
    "pack.yaml": "name: acme\nversion: 1.0.0\ndescription: A pack (test fixture).\n",
    "tools.yaml": [
      "tools:",
      "  - name: acme_log",
      "    description: Recent commits.",
      "    args:",
      "      repo: { type: repo, description: Registered repo id. }",
      "      commit: { type: commit, description: A commit. }",
      `    command: ${command}`,
      "    timeoutMs: 10000",
      "    cap: { bytes: 4096, lines: 50 }",
      "    dataClass: code",
      "    profiles: [owner]",
      "",
    ].join("\n"),
  });
  return home;
}

function load(home: string) {
  return loadPacks({
    names: ["git", "acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(),
    secrets: [],
    identifiers: IDENTIFIERS,
  });
}

/** The pack's refusal reason; the bundled git pack still loads beside it. */
function refusal(command: string): string {
  const l = load(gitPack(command));
  assert.deepEqual(
    l.packs.map((p) => [p.name, p.tools.length]),
    [["git", 4]],
    "the git pack loads; acme doesn't",
  );
  assert.equal(l.refused.length, 1);
  assert.equal(l.refused[0]?.name, "acme");
  return l.refused[0]?.reason ?? "";
}

const spec = (command: string[], args: Record<string, unknown> = { repo: { type: "repo" } }) =>
  ToolSpec.safeParse({
    name: "t",
    description: "x",
    args,
    command,
    timeoutMs: 1000,
    cap: { bytes: 10, lines: 1 },
    dataClass: "code",
    profiles: ["owner"],
  });
const why = (command: string[]): string => {
  const r = spec(command);
  return r.success ? "" : r.error.issues.map((i) => i.message).join("; ");
};

describe("a pack's git command can't undo the hardening: refused when the pack loads or a source syncs", () => {
  it("a -c after the runner's own: git takes the last value, so the pack is refused, naming it", () => {
    const reason = refusal("[git, '--git-dir={repo}', -c, core.pager=less, log, '{commit}']");
    assert.match(reason, /^tools\.yaml: invalid tools\.yaml: /);
    assert.match(reason, /git option -c is not allowed: it sets config/);
    assert.match(reason, /at tools\[0\]\.command\[2\]/);
  });

  it("a command git doesn't build in (it would resolve through the repo's alias.<name>)", () => {
    const reason = refusal("[git, '--git-dir={repo}', lg, '{commit}']");
    assert.match(reason, /git command "lg" is not a built-in read command a manifest may run/);
    assert.match(why(["git", "--git-dir={repo}", "status"]), /"status" is not a built-in read command/);
    assert.match(why(["git", "--git-dir={repo}", "LOG"]), /"LOG" is not a built-in read command/);
  });

  it("a placeholder in the command's place", () => {
    const reason = refusal("[git, '--git-dir={repo}', '{commit}']");
    assert.match(reason, /git's command must be literal: no placeholder or guard can fill it/);
  });

  it("every global option that changes config, paths or how a command is found; --git-dir only as {repo}, once", () => {
    for (const [argv, want] of [
      [["--config-env=core.pager=PAGER"], /--config-env is not allowed: it sets config/],
      [["--config-env", "core.pager=PAGER"], /--config-env is not allowed/],
      [["-C", "/elsewhere"], /-C is not allowed/],
      [["--exec-path=/elsewhere"], /--exec-path is not allowed/],
      [["--work-tree=/elsewhere"], /--work-tree is not allowed/],
      [["--namespace=x"], /--namespace is not allowed/],
      [["--super-prefix=x/"], /--super-prefix is not allowed/],
      [["--bare"], /--bare is not allowed/],
      [["--shallow-file=/x"], /--shallow-file is not allowed/],
      [["--attr-source=HEAD"], /--attr-source is not allowed/],
      [["--list-cmds=alias"], /--list-cmds is not allowed/],
      [["-p"], /-p is not allowed: it turns the pager back on/],
      [["--git-dir=/elsewhere"], /--git-dir is not allowed: it names another repo/],
      [["--git-dir={repo}"], /git takes --git-dir=\{repo\} once/],
      [["--no-such-option"], /--no-such-option is not one a manifest may pass/],
    ] as const) {
      assert.match(why(["git", "--git-dir={repo}", ...argv, "log"]), want, argv.join(" "));
    }
    assert.match(why(["git", "log"]), /names its repo: --git-dir=\{repo\}/);
    assert.match(
      spec(["git", "--git-dir={c}", "log", "{c}"], { c: { type: "commit" } }).success ? "" : "refused",
      /refused/,
      "--git-dir names a repo argument",
    );
    for (const name of [
      "-c",
      "-C",
      "--config-env",
      "--exec-path",
      "--work-tree",
      "--namespace",
      "--super-prefix",
      "--list-cmds",
      "--git-dir",
    ])
      assert.ok(name in GIT_REFUSED_GLOBALS, name);
    assert.equal(why(["git", "--no-pager", "--git-dir={repo}", "--literal-pathspecs", "log"]), "");
  });

  it("a switch that turns back on a program the runner turns off, abbreviated too; git under another name", () => {
    for (const [argv, want] of [
      [["log", "--ext-diff"], /--ext-diff is not allowed/],
      [["show", "--textconv"], /--textconv is not allowed/],
      [["log", "--show-signature"], /--show-signature is not allowed/],
      [["cat-file", "--filters", "x"], /--filters is not allowed/],
      [["cat-file", "--filt", "x"], /--filt is not allowed: --filters/],
      [["grep", "--textc", "x"], /--textc is not allowed: --textconv/],
      [["grep", "--open", "x"], /--open is not allowed: --open-files-in-pager/],
      [["grep", "-nO", "x"], /grep -O is not allowed/],
    ] as const)
      assert.match(why(["git", "--git-dir={repo}", ...argv]), want, argv.join(" "));
    for (const ok of [
      ["log", "--no-ext-diff", "--no-textconv", "--no-show-signature"],
      ["grep", "--text", "-n", "-e", "x"],
      ["cat-file", "--filter=blob:none", "--batch-all-objects", "--batch-check"],
      ["log", "--", "--textconv"],
    ])
      assert.equal(why(["git", "--git-dir={repo}", ...ok]), "", ok.join(" "));
    assert.deepEqual(GIT_REFUSED_OPTIONS, [
      "--ext-diff",
      "--textconv",
      "--filters",
      "--show-signature",
      "--open-files-in-pager",
    ]);
    assert.match(why(["/usr/libexec/git-core/git-log", "x"]), /git under another name/);
    assert.match(why(["GIT", "--git-dir={repo}", "lg"]), /"lg" is not a built-in read command/);
    assert.match(why(["BASH", "-c", "true"]), /program "bash" is not allowed/);
  });

  it("the git pack's tools pass, and use only allowed commands", () => {
    assert.equal(load(tempPacks()).packs.find((p) => p.name === "git")?.tools.length, 4);
    for (const t of pack.tools) {
      assert.ok(GIT_READ_COMMANDS.has(t.command[2] as string), t.name);
      assert.equal(t.command[1], "--git-dir={repo}");
    }
  });
});
