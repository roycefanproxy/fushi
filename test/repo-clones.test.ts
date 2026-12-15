// Repo clones (walkthrough docs/m0/walkthroughs/repo-clones.md, journeys a–i) on real temporary repos: a bare
// "remote", FUSHI's clone made by Clones, coding trees cloned from it, force-pushes, prunes and a gc with a
// keep ref; a fake free-space reading for the disk floor and a movable clock. Every git command fushid runs is
// recorded, and a property test holds that none names the owner's checkout (only the one-time seed reads its
// `.git`).
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it as nodeIt } from "node:test";
import fc from "fast-check";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { PersonaConfig, RepoRegistry } from "../src/core/config/schema.ts";
import { matchCall } from "../src/core/evals/match.ts";
import { readRecording } from "../src/core/evals/recordings.ts";
import { parseToolsYaml, type ToolSpec } from "../src/core/manifests/schema.ts";
import {
  type Db,
  getClone,
  insertWorktree,
  openRegistry,
  setStopped,
  updateWorktree,
} from "../src/core/registry/index.ts";
import {
  CloneBook,
  type CloneBounds,
  Clones,
  DiskGuard,
  dirBytes,
  GIB,
  type GitExec,
  gateCall,
  gateNeed,
  gateRefusal,
  RepoSource,
  spawnGit,
  Trees,
  withGateNote,
} from "../src/core/workspace/index.ts";
import { waitUntil } from "./support/clock.ts";
import { codeHostGitconfig, codeHostRemote, git } from "./support/gitrepo.ts";
import { audits as auditRows } from "./support/registry.ts";

const T0 = Date.parse("2026-11-16T01:00:00.000Z");
const MIN = 60_000;
const OWNER = "lark:owner";
const DM = "lark:oc_dm";
const GIT_TOOLS = parseToolsYaml(
  readFileSync(new URL("../packs/git/tools.yaml", import.meta.url), "utf8"),
).tools;
const tool = (n: string): ToolSpec => {
  const t = GIT_TOOLS.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};

class Owner {
  readonly sent: Array<{ messageId: string; message: OutboundMessage }> = [];
  readonly edits: Array<{ messageId: string; message: OutboundMessage }> = [];
  /** Sends and edits, in order. */
  readonly log: OutboundMessage[] = [];
  #n = 0;
  async send(message: OutboundMessage) {
    const messageId = `lark:om_${++this.#n}`;
    this.sent.push({ messageId, message });
    this.log.push(message);
    return { ok: true as const, sent: { chatId: DM, messageId } };
  }
  async sendCard(build: (chatId: string) => OutboundMessage) {
    return this.send(build(DM));
  }
  async edit(_chat: string, messageId: string, message: OutboundMessage) {
    this.edits.push({ messageId, message });
    this.log.push(message);
    return { ok: true as const, sent: { chatId: DM, messageId } };
  }
  /** Every text sent or edited in, in order. */
  texts(): string[] {
    return this.log.flatMap((m) => (m.form === "text" ? [m.text] : []));
  }
  cards() {
    return this.sent.flatMap((s) => (s.message.form === "approval" ? [s.message] : []));
  }
}

interface EnvOptions {
  /** The repos.yaml body (`repos:` items), given the paths. */
  yaml?: (e: { origin: string; remote: string; checkout: string }) => string;
  bounds?: Partial<CloneBounds>;
  /** Wraps or replaces fushid's git (to stall, slow, or script a command). */
  wrap?: (inner: GitExec, head: string) => GitExec;
}

interface EnvTemplate {
  origin: string;
  remote: string;
  checkout: string;
  clone: string;
  head: string;
  cloneBytes: number;
}

let cachedEnvTemplate: Promise<EnvTemplate> | undefined;

/** Builds `origin.git`, `work/mono` and a bare FUSHI clone once per process, copied per `env()`. */
function envTemplate(): Promise<EnvTemplate> {
  if (cachedEnvTemplate) return cachedEnvTemplate;
  cachedEnvTemplate = (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-clones-tpl-")));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const origin = join(dir, "origin.git");
    const remote = codeHostRemote(origin);
    const checkout = join(dir, "work", "mono");
    const clone = join(dir, "clone");
    await git(["init", "-q", "--bare", "-b", "master", origin]);
    await git(["init", "-q", "-b", "master", checkout]);
    writeFileSync(join(checkout, "app.go"), "package app\n");
    await git(["-C", checkout, "add", "."]);
    await git(["-C", checkout, "commit", "-qm", "init"]);
    await git(["-C", checkout, "remote", "add", "origin", origin]);
    await git(["-C", checkout, "push", "-q", "-u", "origin", "master"]);
    const head = await git(["-C", checkout, "rev-parse", "HEAD"]);
    await git(["init", "--bare", "--quiet", clone]);
    writeFileSync(
      join(clone, "config"),
      `${readFileSync(join(clone, "config"), "utf8")}` +
        `[core]\n\thooksPath = /dev/null\n\tfsmonitor = false\n` +
        `[protocol "ext"]\n\tallow = never\n` +
        `[remote "origin"]\n\turl = ${remote}\n\ttagOpt = --no-tags\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` +
        `[fetch]\n\tprune = true\n\trecurseSubmodules = false\n` +
        `[gc]\n\tauto = 0\n\tpruneExpire = 2.weeks.ago\n`,
    );
    await git([
      `--git-dir=${clone}`,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      origin,
      "+refs/heads/*:refs/remotes/origin/*",
    ]);
    await git([`--git-dir=${clone}`, "commit-graph", "write", "--reachable"]);
    return { origin, remote, checkout, clone, head, cloneBytes: dirBytes(clone) };
  })();
  return cachedEnvTemplate;
}

let seq = 0;

/** A bare origin with one commit on master, the owner's checkout of it, a runtime home; no clone yet. */
async function env(o: EnvOptions = {}) {
  const tpl = await envTemplate();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-clones-")));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const origin = join(root, "origin.git");
  // mono's registered remote: the code host (the bare `origin`, reached by git through `insteadOf`).
  const remote = codeHostRemote(origin);
  codeHostGitconfig(home);
  const checkout = join(root, "work", "mono");
  cpSync(tpl.origin, origin, { recursive: true });
  cpSync(tpl.checkout, checkout, { recursive: true });
  writeFileSync(
    join(checkout, ".git", "config"),
    readFileSync(join(checkout, ".git", "config"), "utf8").replaceAll(tpl.origin, origin),
  );
  const head = tpl.head;
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const yaml =
    o.yaml ??
    ((e) =>
      `  - id: mono\n    remote: ${e.remote}\n    checkout: ${e.checkout}\n    defaultBranch: master\n    allow: code\n`);
  const write = (body: string) => writeFileSync(paths.reposFile, `repos:\n${body}`);
  write(yaml({ origin, remote, checkout }));
  const db = openRegistry(paths.registryFile);
  const clock = { now: T0 };
  const now = () => new Date(clock.now);
  const audit = new AuditLog(db, { now });
  const book = new CloneBook(db);
  const notices: string[] = [];
  const repos = new RepoSource({
    file: paths.reposFile,
    paths,
    audit,
    notify: (t) => notices.push(t),
    home,
    clones: book,
  });
  const calls: Array<{ args: readonly string[]; cwd?: string }> = [];
  const real = spawnGit({
    secrets: () => new Map(),
    baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
  });
  const recorded: GitExec = (args, r) => {
    calls.push({ args, ...(r.cwd ? { cwd: r.cwd } : {}) });
    return real(args, r);
  };
  const gitExec = o.wrap ? o.wrap(recorded, head) : recorded;
  const free = { bytes: 100 * GIB };
  const persona = PersonaConfig.parse({});
  const owner = new Owner();
  const clones = new Clones({
    db,
    book,
    audit,
    git: gitExec,
    paths,
    repos: () => repos.current(),
    everyMinutes: () => repos.fetchConfig().everyMinutes,
    disk: new DiskGuard({ free: () => free.bytes, limits: () => persona.coding }),
    owner,
    out: owner,
    ownerId: () => OWNER,
    now,
    // Generous: a read or start waits on a real git fetch, which an endpoint scanner can slow to many seconds.
    bounds: { readWaitMs: 2 * MIN, startWaitMs: 2 * MIN, ...o.bounds },
  });
  const trees = new Trees({ git: gitExec, sleep: async () => {} });
  /** A commit on origin's master (pushed from the checkout), the new head. */
  const pushCommit = async (file = `f${++seq}.go`) => {
    writeFileSync(join(checkout, file), "package app\n");
    await git(["-C", checkout, "add", "."]);
    await git(["-C", checkout, "commit", "-qm", file]);
    await git(["-C", checkout, "push", "-q", "origin", "master"]);
    return git(["-C", checkout, "rev-parse", "HEAD"]);
  };
  const audits = (kind: string) => auditRows(db, kind, "decision", "refs", "reason");
  const clonePath = join(paths.reposDir, "mono");
  /** The first clone, made through Clones (for journey a and tests exercising first-clone semantics). */
  const cloned = async () => {
    await clones.tick();
    await clones.idle();
    assert.equal(getClone(db, "mono")?.state, "ready");
  };
  /** Pre-seeds mono's ready clone from the template (0 git spawns) for tests starting after first clone. */
  const seeded = () => {
    mkdirSync(paths.reposDir, { recursive: true, mode: 0o700 });
    cpSync(tpl.clone, clonePath, { recursive: true });
    writeFileSync(
      join(clonePath, "config"),
      readFileSync(join(clonePath, "config"), "utf8").replaceAll(tpl.remote, remote),
    );
    const at = new Date(clock.now);
    book.insert({ repoId: "mono", remote, path: clonePath, at });
    book.update("mono", {
      state: "ready",
      waitReason: null,
      sizeBytes: tpl.cloneBytes,
      lastFetchAt: at.toISOString(),
      lastFetchOkAt: at.toISOString(),
      lastFetchError: null,
      failCount: 0,
      reportedAt: null,
      lastGcAt: at.toISOString(),
    });
    assert.equal(getClone(db, "mono")?.state, "ready");
  };
  return {
    root,
    home,
    origin,
    remote,
    checkout,
    head,
    paths,
    db,
    clock,
    audit,
    book,
    repos,
    notices,
    calls,
    free,
    owner,
    clones,
    trees,
    write,
    pushCommit,
    audits,
    clonePath,
    cloned,
    seeded,
  };
}
type Env = Awaited<ReturnType<typeof env>>;

/** No fushid argv names the owner's checkout, except the one seed fetch reading its `.git`. */
function assertCheckoutUntouched(e: Pick<Env, "calls" | "checkout">): void {
  assert.ok(e.calls.length > 0);
  for (const c of e.calls) {
    const line = c.args.join(" ");
    if (c.cwd) assert.ok(!c.cwd.startsWith(e.checkout), `cwd of ${line}`);
    for (const [i, a] of c.args.entries()) {
      if (!a.includes(e.checkout)) continue;
      const seed =
        c.args.includes("fetch") &&
        a === join(e.checkout, ".git") &&
        // The path after the options' end, so it can never read as one.
        c.args[i - 1] === "--" &&
        c.args[i - 2] === "--no-write-fetch-head";
      assert.ok(seed, `names the checkout: ${line}`);
    }
    for (const opt of ["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.ext.allow=never"])
      assert.ok(c.args.includes(opt), `${opt}: ${line}`);
  }
}

/** An approved brief row (a worktree row names one). */
function insertBriefForTest(db: Db, briefId: string): void {
  db.prepare(
    `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, scope, acceptance_tests, status, created_at)
       VALUES (?, ?, 'fix', 'mono', 'master', '[]', 'x', 't', 'approved', ?)`,
  ).run(briefId, briefId.padEnd(64, "0"), new Date(T0).toISOString());
}

/** These tests spawn real git; under an endpoint scanner's load one can take minutes, so each gets 10 min. */
const REAL_GIT_TEST_MS = 10 * MIN;
function it(name: string, fn: () => Promise<void> | void): void {
  nodeIt(name, { timeout: REAL_GIT_TEST_MS }, fn);
}

const code = (repo: string, commit: string) => ({ repo, commit, path: "app.go" });

describe("repo clones (a): the first clone", () => {
  it("registration queues it; it is seeded from the checkout, fetched with progress, renamed into place; reads use it", async () => {
    const e = await env();
    // Before the clone: read only, "cloning", the clone's path (not there yet), and the Gate refuses.
    assert.equal(e.repos.get("mono")?.allow, "read");
    assert.match(e.notices.join("\n"), /mono stays read-only: its clone isn't ready yet\./);
    await e.clones.tick();
    assert.equal(e.audits("clone.queued").length, 1);
    await e.clones.idle();
    const row = getClone(e.db, "mono");
    assert.equal(row?.state, "ready");
    assert.ok((row?.sizeBytes ?? 0) > 0);
    assert.ok(existsSync(join(e.clonePath, "HEAD")));
    assert.ok(!existsSync(join(e.paths.reposDir, ".mono.partial")));
    // Its config, written by fushid: hooks off, no tags, prune, no auto gc, 2-week prune, origin the remote.
    const cfg = (k: string) => git(["--git-dir", e.clonePath, "config", "--get-all", k]);
    assert.equal(await cfg("core.hooksPath"), "/dev/null");
    assert.equal(await cfg("remote.origin.url"), e.remote);
    assert.equal(await cfg("remote.origin.fetch"), "+refs/heads/*:refs/remotes/origin/*");
    assert.equal(await cfg("gc.auto"), "0");
    assert.equal(await cfg("gc.pruneExpire"), "2.weeks.ago");
    // Only origin's branches, never a local branch of the owner's.
    assert.equal(
      await git(["--git-dir", e.clonePath, "for-each-ref", "--format=%(refname)"]),
      "refs/remotes/origin/master",
    );
    // The registry reloads on the clone's state: coding now, reading the clone.
    const r = e.repos.get("mono");
    assert.equal(r?.allow, "code");
    assert.equal(r?.gitDir, e.clonePath);
    assert.match(e.notices.at(-1) ?? "", /Repo registry: mono \(coding\)\./);
    // The progress message: the seed's line, then the same message edited to the result.
    const first = e.owner.sent[0];
    assert.ok(first?.message.form === "text");
    assert.match(first.message.text, /^Cloning mono from your checkout's copy of origin/);
    assert.match(
      e.owner.texts().at(-1) ?? "",
      /^mono cloned: .* in \d+ s\. Code reads use it; it's fetched every hour\.$/,
    );
    assert.equal(e.owner.edits.at(-1)?.messageId, first.messageId);
    assert.equal(e.audits("clone.ready").length, 1);
    // A read at a commit the clone has: no fetch, no note.
    const fetches = e.audits("repo.fetch").length;
    assert.deepEqual(await e.clones.ready("mono", { commits: [e.head] }), { ok: true });
    assert.equal(e.audits("repo.fetch").length, fetches);
    assertCheckoutUntouched(e);
  });

  it("2': below the resume mark plus the estimate it waits, says so once, and starts by itself", async () => {
    const e = await env();
    e.free.bytes = 24 * GIB;
    await e.clones.tick();
    await e.clones.tick();
    assert.equal(getClone(e.db, "mono")?.state, "waiting");
    assert.equal(getClone(e.db, "mono")?.waitReason, "disk");
    const says = e.owner.texts().filter((t) => t.startsWith("Not cloning mono yet"));
    assert.equal(says.length, 1);
    assert.match(
      says[0] ?? "",
      /24 GiB free, and a clone starts only at 30 GiB plus its size\. It starts by itself\./,
    );
    assert.match(
      ((await e.clones.ready("mono", { commits: [e.head] })) as { reason: string }).reason,
      /waits for disk space/,
    );
    e.free.bytes = 100 * GIB;
    await e.cloned();
  });

  it("3': an unreachable remote: the partial folder goes, the owner is told once with the retry; `repos fetch` retries", async () => {
    const e = await env({
      yaml: (p) => `  - id: mono\n    remote: ${p.origin}-gone\n    defaultBranch: master\n    allow: read\n`,
    });
    await e.clones.tick();
    await e.clones.idle();
    const row = getClone(e.db, "mono");
    assert.equal(row?.state, "failed");
    assert.ok(row?.lastFetchError);
    assert.ok(!existsSync(join(e.paths.reposDir, ".mono.partial")));
    const told = e.owner.texts().filter((t) => t.startsWith("Couldn't clone mono"));
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /Retry now with `fushi repos fetch mono`\.$/);
    // The next ticks within the hour don't retry; a failure the next hour isn't told again the same day.
    e.clock.now += 10 * MIN;
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.audits("clone.started").length, 1);
    e.clock.now += 61 * MIN;
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.audits("clone.started").length, 2);
    assert.equal(e.owner.texts().filter((t) => t.startsWith("Couldn't clone mono")).length, 1);
    // The Gate refuses with the reason; the owner fixes the path and retries at once.
    assert.match(
      ((await e.clones.ready("mono", { commits: [e.head] })) as { reason: string }).reason,
      /clone failed/,
    );
    renameSync(e.origin, `${e.origin}-gone`);
    assert.equal((await e.clones.fetchNow("mono", OWNER)).text, "Cloning mono now.");
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "ready");
  });

  it("3'', 3''': a stalled transfer fails as stalled; the kill switch kills a clone, which starts over after a start", async () => {
    let hold = true;
    // Scripted git: tests the stall watch and kill-switch abort without spawning real git or waiting 10 s.
    const scripted =
      (_inner: GitExec, head: string): GitExec =>
      async (args, r) => {
        if (args.includes("init")) {
          const partial = args.at(-1) as string;
          mkdirSync(join(partial, "objects"), { recursive: true });
          writeFileSync(join(partial, "HEAD"), "ref: refs/heads/master\n");
          return { code: 0, stdout: "", stderr: "" };
        }
        if (hold && args.includes("--progress") && args.includes("origin")) {
          // Never a byte of progress: wait for the stall watch (or the kill switch) to abort.
          await new Promise<void>((res) => r.signal?.addEventListener("abort", () => res(), { once: true }));
          return { code: null, stdout: "", stderr: "", aborted: true };
        }
        if (args.includes("rev-parse")) return { code: 0, stdout: `${head}\n`, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
    const e = await env({ wrap: scripted, bounds: { stallMs: 250 } });
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "failed");
    assert.equal(getClone(e.db, "mono")?.lastFetchError, "stalled");
    // A retry, then the kill switch mid-clone.
    e.clock.now += 61 * MIN;
    await e.clones.tick();
    await waitUntil(() => getClone(e.db, "mono")?.state === "cloning");
    setStopped(e.db, true, OWNER);
    e.clones.killSwitch(true);
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "waiting");
    assert.equal(getClone(e.db, "mono")?.waitReason, "stopped");
    assert.ok(!existsSync(join(e.paths.reposDir, ".mono.partial")));
    assert.ok(
      e.owner.texts().includes("Cloning mono: stopped with FUSHI. It starts over when FUSHI starts."),
    );
    hold = false;
    setStopped(e.db, false, OWNER);
    e.clones.killSwitch(false);
    await e.cloned();
  });

  it("3'''': the kill switch during the seed starts no fetch from the remote", async () => {
    let seeding: () => void = () => {};
    const seedStarted = new Promise<void>((res) => {
      seeding = res;
    });
    const holdSeed: (inner: GitExec) => GitExec = (inner) => async (args, r) => {
      if (args.includes("--no-write-fetch-head") && args.includes("--progress")) {
        seeding();
        // The seed runs until the kill switch aborts it.
        await new Promise<void>((res) => r.signal?.addEventListener("abort", () => res(), { once: true }));
        return { code: null, stdout: "", stderr: "", aborted: true };
      }
      return inner(args, r);
    };
    const e = await env({ wrap: holdSeed, bounds: { stallMs: 10 * MIN } });
    await e.clones.tick();
    await seedStarted;
    setStopped(e.db, true, OWNER);
    e.clones.killSwitch(true);
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "waiting");
    assert.equal(getClone(e.db, "mono")?.waitReason, "stopped");
    assert.ok(
      !e.calls.some((c) => c.args.includes("--prune") && c.args.includes("origin")),
      "no fetch from the remote after the kill switch",
    );
  });

  it("1': `allow: code` before the clone is ready loads as read, and switches to code when it is", async () => {
    const e = await env();
    assert.equal(e.repos.get("mono")?.allow, "read");
    await e.cloned();
    assert.equal(e.repos.get("mono")?.allow, "code");
  });
});

describe("repo clones (b): a code read, present, missing, fetch failed; code_head", () => {
  it("a missing commit waits on a fetch; one not on the remote is refused once fetched; a failure names the clone's age", async () => {
    const e = await env();
    e.seeded();
    const fresh = await e.pushCommit();
    // Under 2 min after the clone's fetch: no new fetch, one `fetch origin <sha>`, then the commit is there.
    let r = await e.clones.ready(
      "mono",
      gateNeed(tool("code_read"), code("mono", fresh))?.need ?? { commits: [] },
    );
    assert.deepEqual(r, { ok: true, note: "[mono fetched just now]" });
    // Later: a whole fetch first.
    e.clock.now += 5 * MIN;
    const next = await e.pushCommit();
    r = await e.clones.ready("mono", { commits: [next] });
    assert.deepEqual(r, { ok: true, note: "[mono fetched just now]" });
    assert.ok(e.audits("repo.fetch").some((a) => JSON.parse(a.refs).trigger === "read"));
    // A made-up hash: one sha fetch, then refused; asking again within 2 min starts no other fetch.
    const bogus = "0123456789abcdef0123456789abcdef01234567";
    r = await e.clones.ready("mono", { commits: [bogus] });
    assert.equal(r.ok, false);
    assert.match(
      (r as { reason: string }).reason,
      /^Commit 0123456 isn't on mono's remote as of \d\d:\d\d\. Check the hash\.$/,
    );
    const n = e.audits("repo.fetch").length;
    r = await e.clones.ready("mono", { commits: [bogus] });
    assert.equal(r.ok, false);
    assert.equal(e.audits("repo.fetch").length, n, "no fetch for the same miss");
    // The remote unreachable: refused with the reason, the clone's age and its master.
    e.clock.now += 90 * MIN;
    renameSync(e.origin, `${e.origin}-away`);
    r = await e.clones.ready("mono", { commits: ["fedcba9876543210fedcba9876543210fedcba98"] });
    assert.equal(r.ok, false);
    assert.match(
      (r as { reason: string }).reason,
      /^Commit fedcba9 isn't in mono's clone and the fetch failed \(.+\)\. The clone is as of \d\d:\d\d \(1 h 3\d min ago\); master there is [0-9a-f]{7} \([^)]+\)\. Code at [0-9a-f]{7} or older can still be read\.$/,
    );
    // A present commit still reads, fetch or not.
    assert.deepEqual(await e.clones.ready("mono", { commits: [e.head] }), { ok: true });
    renameSync(`${e.origin}-away`, e.origin);
  });

  it("code_head: fresh within 10 min; older is fetched; a failed fetch serves the last state with its age", async () => {
    const e = await env();
    e.seeded();
    const need = gateNeed(tool("code_head"), { repo: "mono", branch: "master" })?.need;
    assert.deepEqual(need, { commits: [], freshMs: 10 * MIN });
    e.clock.now += 7 * MIN;
    assert.deepEqual(await e.clones.ready("mono", need as never), {
      ok: true,
      note: "[as fetched 7 min ago]",
    });
    e.clock.now += 18 * MIN;
    assert.deepEqual(await e.clones.ready("mono", need as never), { ok: true, note: "[fetched just now]" });
    e.clock.now += 3 * 60 * MIN;
    renameSync(e.origin, `${e.origin}-away`);
    const r = await e.clones.ready("mono", need as never);
    assert.equal(r.ok, true);
    assert.match((r as { note: string }).note, /^\[as fetched 3 h ago, \d\d:\d\d; fetching failed: .+\]$/);
  });

  it("the Gate reads a call's repo and commits; its refusal is the runner's; its note goes ahead of the runner's", async () => {
    // A tool without a repo argument needs nothing; a bad hash is left to the runner.
    assert.equal(gateNeed(tool("code_read"), { commit: "x" }), undefined);
    assert.deepEqual(gateNeed(tool("code_search"), { repo: "mono", commit: "A".repeat(40), pattern: "x" }), {
      repoId: "mono",
      need: { commits: ["a".repeat(40)] },
    });
    assert.deepEqual(gateNeed(tool("code_read"), { repo: "mono", commit: "abc" }), {
      repoId: "mono",
      need: { commits: [] },
    });
    const e = await env();
    const refused = await gateCall(e.clones, tool("code_read"), code("mono", e.head));
    assert.equal(refused.ok, false, "still being cloned");
    const r = gateRefusal(tool("code_read"), (refused as { reason: string }).reason);
    assert.equal(r.outcome, "refused");
    assert.match(r.reason ?? "", /^mono is still being cloned: try again in a few minutes\.$/);
    e.seeded();
    const fresh = await e.pushCommit();
    const g = await gateCall(e.clones, tool("code_read"), code("mono", fresh));
    assert.deepEqual(g, { ok: true, note: "[mono fetched just now]" });
    const served = withGateNote(
      { ...r, outcome: "ok", text: "package app\n", reason: undefined, note: "[output truncated]" } as never,
      (g as { note: string }).note,
    );
    assert.equal(served.note, "[mono fetched just now] [output truncated]");
    assert.equal(served.text, "package app\n", "never in the served text");
  });
});

describe("repo clones (c): a coding start's fetch and its fallback", () => {
  it("fetches before a start; on failure the last fetched state up to 4 h old, then a refusal", async () => {
    const e = await env();
    e.seeded();
    assert.deepEqual(
      await e.clones.beforeStart("mono"),
      { ok: true, fetchedNow: true },
      "a fetch ended under 2 min ago",
    );
    e.clock.now += 30 * MIN;
    assert.deepEqual(await e.clones.beforeStart("mono"), { ok: true, fetchedNow: true });
    renameSync(e.origin, `${e.origin}-away`);
    e.clock.now += 3 * 60 * MIN;
    const old = await e.clones.beforeStart("mono");
    assert.equal(old.ok && !old.fetchedNow ? Math.round(old.agoMs / MIN) : -1, 180);
    assert.ok(old.ok && !old.fetchedNow && old.error);
    e.clock.now += 2 * 60 * MIN;
    const gone = await e.clones.beforeStart("mono");
    assert.equal(gone.ok, false);
    assert.match((gone as { reason: string }).reason, /^mono's clone is 5 h old and fetching fails \(.+\)$/);
  });
});

describe("repo clones (d): the scheduled fetch", () => {
  it("every repo at start, then hourly; the third failure in a row is told, then the recovery; a weekly gc", async () => {
    const e = await env();
    e.seeded();
    // Start: every repo due.
    await e.clones.reconcile();
    await e.clones.tick();
    await e.clones.idle();
    const triggers = () => e.audits("repo.fetch").map((a) => JSON.parse(a.refs).trigger as string);
    assert.deepEqual(triggers(), ["start"]);
    // fushid's ticks, a minute apart.
    const step = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        e.clock.now += MIN;
        await e.clones.tick();
        await e.clones.idle();
      }
    };
    await step(30);
    assert.equal(triggers().length, 1, "not due yet");
    await step(31);
    assert.deepEqual(triggers(), ["start", "schedule"]);
    // Three failures in a row: the owner hears at the third, once.
    renameSync(e.origin, `${e.origin}-away`);
    await step(60);
    await step(60);
    assert.equal(e.owner.texts().filter((t) => /^mono: fetching fails since/.test(t)).length, 0);
    await step(60);
    await step(60);
    const failing = e.owner.texts().filter((t) => /^mono: fetching fails since/.test(t));
    assert.equal(failing.length, 1);
    assert.match(
      failing[0] ?? "",
      /Reads use the clone as of .*; coding starts say so\. `\/fushi repos` for every repo\.$/,
    );
    renameSync(`${e.origin}-away`, e.origin);
    await step(60);
    assert.match(e.owner.texts().at(-1) ?? "", /^mono: fetching works again \(it failed for .+\)\.$/);
    // A week after the last gc, a good fetch runs the next one.
    assert.equal(e.audits("repo.gc").length, 0);
    e.book.update("mono", { lastGcAt: new Date(e.clock.now - 8 * 24 * 60 * MIN).toISOString() });
    await step(60);
    assert.equal(e.audits("repo.gc").length, 1);
    // `/fushi repos fetch` and the list.
    const head = await e.pushCommit();
    const out = await e.clones.fetchNow("mono", OWNER);
    assert.match(
      out.text,
      new RegExp(`^mono fetched: 1 ref moved, master [0-9a-f]{7}… → ${head.slice(0, 7)}…\\.$`),
    );
    const lines = e.clones.lines(await e.clones.list());
    assert.match(
      lines[0] ?? "",
      new RegExp(`^mono · ready · \\d+ KB · fetched 0 min ago · master ${head.slice(0, 7)}…$`),
    );
  });

  it("1': nothing fetches while stopped or during the first clone", async () => {
    const e = await env();
    e.seeded();
    setStopped(e.db, true, OWNER);
    e.clock.now += 120 * MIN;
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.audits("repo.fetch").length, 0);
    assert.match((await e.clones.fetchNow("mono", OWNER)).text, /FUSHI is stopped/);
  });
});

/** A clone-layout tree from the clone's master, with its keep ref, as the coding desk makes one. */
async function tree(e: Env, name: string, base: string) {
  const root = join(e.paths.worktreesDir, "mono");
  const path = join(root, name);
  const made = await e.clones.withKeep("mono", name, base, () =>
    e.trees.createTree({
      clone: e.clonePath,
      tree: path,
      root,
      remote: e.remote,
      branch: `fushi/${name}`,
      commit: base,
    }),
  );
  assert.deepEqual(made, { ok: true });
  return { path, root };
}

describe("repo clones (e): a fetch, a force-push, a prune and a gc while a tree exists", () => {
  it("the tree keeps its files, branch, commits and its base's history; the clone is never written by it", async () => {
    const e = await env();
    e.seeded();
    const t = await tree(e, "w1", e.head);
    // The session commits in its tree: its own .git, not the clone.
    writeFileSync(join(t.path, "app.go"), "package app\n// fix\n");
    await git(["-C", t.path, "commit", "-qam", "fix"]);
    const tip = await git(["-C", t.path, "rev-parse", "HEAD"]);
    await assert.rejects(
      git(["--git-dir", e.clonePath, "cat-file", "-e", tip]),
      "the clone never has the tree's commit",
    );
    // Upstream rewrites master (a force-push) and the clone fetches with prune; then a gc that prunes all it may.
    await git(["-C", e.checkout, "checkout", "-q", "--orphan", "rewrite"]);
    writeFileSync(join(e.checkout, "new.go"), "package app\n");
    await git(["-C", e.checkout, "add", "-A"]);
    await git(["-C", e.checkout, "commit", "-qm", "rewrite"]);
    await git(["-C", e.checkout, "push", "-q", "--force", "origin", "rewrite:master"]);
    e.clock.now += 61 * MIN;
    assert.equal((await e.clones.fetch("mono", "schedule")).ok, true);
    await git(["--git-dir", e.clonePath, "-c", "gc.pruneExpire=now", "gc", "--quiet", "--prune=now"]);
    // The keep ref held the base: the tree still reads its whole history through the alternates.
    assert.equal(await git(["-C", t.path, "log", "--format=%s", "-2"]), "fix\ninit");
    assert.equal(await git(["-C", t.path, "status", "--porcelain"]), "");
    assert.equal(await git(["--git-dir", e.clonePath, "rev-parse", `refs/fushi/keep/w1`]), e.head);
    // Cleanup: the tree goes (inside its root only), the keep ref with it; the clone stays.
    assert.deepEqual(e.trees.removeTree({ tree: t.path, root: t.root, clone: e.clonePath }), { ok: true });
    await e.clones.dropKeep("mono", "w1");
    assert.ok(!existsSync(t.path));
    await assert.rejects(git(["--git-dir", e.clonePath, "rev-parse", "--verify", "refs/fushi/keep/w1"]));
    assert.deepEqual(e.trees.removeTree({ tree: e.clonePath, root: t.root }), {
      ok: false,
      reason: `${e.clonePath} isn't inside ${t.root}`,
    });
    assertCheckoutUntouched(e);
  });
});

describe("repo clones (f): the disk floor", () => {
  it("below 20 GiB nothing fetches and a missing commit is refused; at 30 GiB fetching resumes", async () => {
    const e = await env();
    e.seeded();
    e.free.bytes = 14 * GIB;
    await e.clones.tick();
    const fresh = await e.pushCommit();
    e.clock.now += 5 * MIN;
    const r = await e.clones.ready("mono", { commits: [fresh] });
    assert.equal(r.ok, false);
    assert.match(
      (r as { reason: string }).reason,
      /^Commit [0-9a-f]{7} isn't in mono's clone, and fetching is paused \(14 GiB free\)\. The clone is as of /,
    );
    assert.match((await e.clones.fetchNow("mono", OWNER)).text, /^Fetching is paused: 14 GiB free\.$/);
    e.clock.now += 120 * MIN;
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.audits("repo.fetch").length, 0);
    e.free.bytes = 25 * GIB;
    await e.clones.tick();
    assert.match((await e.clones.fetchNow("mono", OWNER)).text, /paused/, "hysteresis: 25 GiB isn't enough");
    e.free.bytes = 31 * GIB;
    await e.clones.tick();
    await e.clones.idle();
    assert.ok(e.audits("repo.fetch").length > 0, "the due fetch runs at once");
    assert.deepEqual(await e.clones.ready("mono", { commits: [fresh] }), { ok: true });
  });
});

describe("repo clones (g): removing a repo", () => {
  it("nothing is deleted on the edit; a card; Delete waits for the last tree; the folder goes; re-adding reuses a kept clone", async () => {
    const e = await env();
    e.seeded();
    insertBriefForTest(e.db, "b1");
    insertWorktree(e.db, {
      worktreeId: "w1",
      repoId: "mono",
      briefId: "b1",
      approvalId: "a1",
      subject: "x",
      path: join(e.paths.worktreesDir, "mono", "x"),
      branch: "fushi/x",
      base: "master",
      state: "creating",
      at: new Date(T0),
    });
    updateWorktree(e.db, "w1", { state: "active" });
    writeFileSync(e.paths.reposFile, "repos: []\n");
    await e.clones.tick();
    assert.equal(getClone(e.db, "mono")?.state, "orphaned");
    assert.ok(existsSync(e.clonePath), "never deleted on a file edit");
    await waitUntil(() => e.owner.cards().length === 1);
    const card = e.owner.cards()[0];
    assert.equal(card?.title, "Delete mono's clone?");
    assert.match(
      card?.reasons[0] ?? "",
      /KB at .*repos\/mono\. 1 coding session still uses it; its repo memory stays\./,
    );
    assert.deepEqual(
      card?.buttons.map((b) => b.label),
      ["Delete when it closes", "Keep"],
    );
    assert.equal(
      (await e.clones.ready("mono", { commits: [e.head] })).ok,
      true,
      "an unregistered repo is the runner's to refuse",
    );
    e.clones.click({ cardId: "delete:mono", choice: "delete", by: OWNER });
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "removing");
    await e.clones.tick();
    await e.clones.idle();
    assert.ok(existsSync(e.clonePath), "its tree still borrows from it");
    updateWorktree(e.db, "w1", { state: "removed" });
    await e.clones.tick();
    await e.clones.idle();
    assert.ok(!existsSync(e.clonePath));
    assert.equal(getClone(e.db, "mono"), undefined);
    assert.match(e.owner.texts().at(-1) ?? "", /^Deleted mono's clone \(\d+ KB\)\.$/);
    assert.equal(e.audits("clone.removed").length, 1);
  });

  it("Keep: listed as not registered and never fetched; the same id and remote again reuse it", async () => {
    const e = await env();
    await e.cloned();
    writeFileSync(e.paths.reposFile, "repos: []\n");
    await e.clones.tick();
    await waitUntil(() => e.owner.cards().length === 1);
    e.clones.click({ cardId: "delete:mono", choice: "keep", by: OWNER });
    await e.clones.idle();
    assert.match(e.clones.lines(await e.clones.list())[0] ?? "", /^mono · not registered · \d+ KB$/);
    e.clock.now += 120 * MIN;
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.audits("repo.fetch").length, 0);
    e.write(`  - id: mono\n    remote: ${e.remote}\n    defaultBranch: master\n    allow: read\n`);
    await e.clones.tick();
    assert.equal(getClone(e.db, "mono")?.state, "ready");
    assert.equal(e.audits("clone.started").length, 1, "no second download");
  });

  it("a decided card ignores a second tap: after Keep, a stale Delete deletes nothing and is audited", async () => {
    const e = await env();
    e.seeded();
    writeFileSync(e.paths.reposFile, "repos: []\n");
    await e.clones.tick();
    await waitUntil(() => e.owner.cards().length === 1);
    e.clones.click({ cardId: "delete:mono", choice: "keep", by: OWNER });
    await e.clones.idle();
    const edits = e.owner.edits.length;
    e.clones.click({ cardId: "delete:mono", choice: "delete", by: OWNER });
    await e.clones.idle();
    assert.equal(getClone(e.db, "mono")?.state, "orphaned");
    assert.ok(existsSync(e.clonePath), "kept, as the owner answered");
    assert.equal(e.owner.edits.length, edits, "the card isn't edited again");
    assert.deepEqual(
      e.audits("clone.card").map((a) => [a.decision, a.reason]),
      [
        ["keep", null],
        ["ignored", "decided already"],
      ],
    );
  });
});

describe("repo clones (h): moving a repo from the owner's checkout to a clone", () => {
  it("a legacy entry reads the checkout and never fetches; with a remote it is seeded, then reads move to the clone", async () => {
    const e = await env({
      yaml: (p) =>
        `  - id: mono\n    gitDir: ${p.checkout}/.git\n    defaultBranch: master\n    worktreeDir: ${p.checkout}/.worktrees\n    allow: read\n`,
    });
    writeFileSync(join(e.checkout, ".gitignore"), ".worktrees/\n");
    // Earlier coding sessions left a branch and a worktree in the checkout.
    await git(["-C", e.checkout, "branch", "fushi/old-fix"]);
    await git(["-C", e.checkout, "branch", "own-work"]);
    await e.clones.tick();
    await e.clones.idle();
    assert.equal(e.repos.get("mono")?.gitDir, join(e.checkout, ".git"));
    assert.equal(e.calls.length, 0, "no fushid git command for a legacy entry");
    // The owner adds the remote and keeps gitDir for now: reads stay on gitDir until the clone is ready.
    e.write(
      `  - id: mono\n    remote: ${e.remote}\n    gitDir: ${e.checkout}/.git\n    defaultBranch: master\n    allow: read\n`,
    );
    assert.equal(e.repos.get("mono")?.gitDir, join(e.checkout, ".git"));
    assert.deepEqual(
      await e.clones.ready("mono", { commits: [e.head] }),
      { ok: true },
      "the legacy gitDir until ready",
    );
    await e.clones.tick();
    await e.clones.idle();
    const r = e.repos.get("mono");
    assert.equal(r?.gitDir, e.clonePath);
    assert.equal(r?.formerGitDir, join(e.checkout, ".git"));
    assert.equal(getClone(e.db, "mono")?.formerGitDir, join(e.checkout, ".git"));
    // Only origin's refs came across: no local branch of the owner's, not even its fushi/ ones.
    assert.equal(
      await git(["--git-dir", e.clonePath, "for-each-ref", "--format=%(refname)"]),
      "refs/remotes/origin/master",
    );
    const texts = e.owner.texts();
    assert.ok(
      texts.includes(
        "mono now reads FUSHI's own clone. Rename `gitDir:` to `checkout:` in repos.yaml; FUSHI no longer reads your checkout.",
      ),
    );
    assert.ok(
      texts.some((t) =>
        t.startsWith(`Left in ${e.checkout} from earlier coding sessions: 1 \`fushi/…\` branch.`),
      ),
      texts.join("\n"),
    );
    // The owner's checkout: its refs and config as they were.
    assert.equal(
      await git(["-C", e.checkout, "for-each-ref", "--format=%(refname)", "refs/heads"]),
      "refs/heads/fushi/old-fix\nrefs/heads/master\nrefs/heads/own-work",
    );
    assertCheckoutUntouched(e);
    // Eval captures from before the move (`--git-dir=<the owner's .git>`) and after (the clone) both read as mono.
    for (const dir of [join(e.checkout, ".git"), e.clonePath]) {
      const rec = readRecording(
        "01.json",
        {
          tool: "code_read",
          argv: ["git", `--git-dir=${dir}`, "show", "--no-textconv", `${e.head}:app.go`],
          exitCode: 0,
          stdout: "package app\n",
          stderr: "",
          capturedAt: "2026-11-16T09:00:00+08:00",
        },
        GIT_TOOLS,
        { repos: e.repos.current() },
      );
      assert.equal(rec.unserved, undefined, rec.why ?? "");
      assert.equal(rec.args.repo, "mono");
    }
    // The owner renames gitDir to checkout: the former path still maps.
    e.write(
      `  - id: mono\n    remote: ${e.remote}\n    checkout: ${e.checkout}\n    defaultBranch: master\n    allow: code\n`,
    );
    assert.equal(e.repos.get("mono")?.formerGitDir, join(e.checkout, ".git"));
    assert.equal(e.repos.get("mono")?.allow, "code");
  });

  it("a code_head recording captured after the replay's now is never served (the no-hindsight rule)", () => {
    const now = new Date("2026-11-16T09:00:00+08:00");
    const rec = (capturedAt: string) =>
      ({
        file: capturedAt,
        tool: "code_head",
        args: { repo: "mono", branch: "master" },
        capturedAt,
        stdout: "",
      }) as never;
    const t = tool("code_head");
    assert.equal(
      matchCall([rec("2026-11-16T09:01:30+08:00")], t, { repo: "mono", branch: "master" }, undefined, now)
        .kind,
      "exact",
    );
    assert.equal(
      matchCall([rec("2026-11-16T09:03:00+08:00")], t, { repo: "mono", branch: "master" }, undefined, now)
        .kind,
      "miss",
    );
  });
});

describe("repo clones (i): fushid down for a week", () => {
  it("at start a half clone is deleted and made again, a lost clone is cloned again, stray keep refs go, every repo is fetched", async () => {
    const e = await env();
    e.seeded();
    await tree(e, "gone", e.head);
    await tree(e, "held", e.head);
    insertBriefForTest(e.db, "b2");
    insertWorktree(e.db, {
      worktreeId: "held",
      repoId: "mono",
      briefId: "b2",
      approvalId: "a2",
      subject: "held",
      path: join(e.paths.worktreesDir, "mono", "held"),
      branch: "fushi/held",
      base: "master",
      state: "creating",
      at: new Date(T0),
    });
    updateWorktree(e.db, "held", { state: "active" });
    mkdirSync(join(e.paths.reposDir, ".other.partial"), { recursive: true });
    e.clock.now += 7 * 24 * 60 * MIN;
    await e.clones.reconcile();
    assert.ok(!existsSync(join(e.paths.reposDir, ".other.partial")));
    const keeps = await git([
      "--git-dir",
      e.clonePath,
      "for-each-ref",
      "--format=%(refname)",
      "refs/fushi/keep/",
    ]);
    assert.equal(keeps, "refs/fushi/keep/held");
    await e.clones.tick();
    await e.clones.idle();
    assert.deepEqual(
      e.audits("repo.fetch").map((a) => JSON.parse(a.refs).trigger),
      ["start"],
    );
    // A clone folder lost while down: cloned again.
    rmSync(e.clonePath, { recursive: true, force: true });
    await e.clones.reconcile();
    assert.equal(getClone(e.db, "mono")?.state, "waiting");
    await e.cloned();
  });
});

describe("repo clones: repos.yaml", () => {
  const parse = (body: string) => RepoRegistry.safeParse({ repos: [body] });
  it("a remote is git@host:path, ssh://, https:// without credentials or a local path; one id per remote", () => {
    const entry = (remote: string) => ({ id: "x", remote, defaultBranch: "main", allow: "read" });
    for (const ok of [
      "git@code.example.com:platform/mono.git",
      "ssh://git@code.example.com/platform/mono.git",
      "https://code.example.com/payments/payments.git",
      "/srv/git/mono.git",
      "~/src/mono",
    ])
      assert.ok(RepoRegistry.safeParse({ repos: [entry(ok)] }).success, ok);
    for (const bad of [
      "https://user:pw@code.example.com/x.git",
      "https://token@code.example.com/x.git",
      "ssh://git:pw@code.example.com/x.git",
      "http://code.example.com/x.git",
      "ext::sh -c touch% /tmp/x",
      "file:///srv/x",
      "code.example.com:-oProxyCommand=x",
      "relative/path",
    ])
      assert.ok(!RepoRegistry.safeParse({ repos: [entry(bad)] }).success, bad);
    assert.ok(!parse({ id: "x", defaultBranch: "main", allow: "read" } as never).success, "remote or gitDir");
    const two = RepoRegistry.safeParse({
      repos: [entry("/srv/a.git"), { ...entry("/srv/a.git"), id: "y" }],
    });
    assert.ok(!two.success);
    assert.match(two.error?.issues[0]?.message ?? "", /one id per remote/);
    assert.equal(RepoRegistry.parse({}).fetch.everyMinutes, 60);
    assert.ok(!RepoRegistry.safeParse({ fetch: { everyMinutes: 5 } }).success);
    assert.ok(
      RepoRegistry.safeParse({ repos: [{ ...entry("/srv/a.git"), follow: ["main", "release/*"] }] }).success,
    );
    assert.ok(!RepoRegistry.safeParse({ repos: [{ ...entry("/srv/a.git"), follow: ["../x"] }] }).success);
  });

  it("follow narrows what's fetched, the default branch always; worktreeDir with a remote is ignored with a line", async () => {
    const e = await env({
      yaml: (p) =>
        `  - id: mono\n    remote: ${p.origin}\n    defaultBranch: master\n    follow: ["release/*"]\n    worktreeDir: /tmp/ignored\n    allow: read\n`,
    });
    await git([
      "-C",
      e.checkout,
      "push",
      "-q",
      "origin",
      "master:refs/heads/release/1",
      "master:refs/heads/other",
    ]);
    await e.cloned();
    assert.equal(
      await git(["--git-dir", e.clonePath, "for-each-ref", "--format=%(refname)"]),
      "refs/remotes/origin/master\nrefs/remotes/origin/release/1",
    );
    assert.equal(e.repos.get("mono")?.worktreeDir, join(e.paths.worktreesDir, "mono"));
    assert.ok(e.notices.some((n) => n.includes("`worktreeDir` is ignored with `remote`")));
  });
});

describe("repo clones: no fushid argv names the owner's checkout (property)", () => {
  it("whatever runs, in any order: clone, fetches, misses, keep refs, trees, removal", async () => {
    const ops = ["fetch", "miss", "head", "tree", "remove", "sha", "start"] as const;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...ops), { minLength: 1, maxLength: 6 }), async (seqOps) => {
        const e = await env();
        await e.cloned();
        let n = 0;
        for (const op of seqOps) {
          e.clock.now += 3 * MIN;
          if (op === "fetch") await e.clones.fetch("mono", "schedule");
          else if (op === "miss") await e.clones.ready("mono", { commits: [await e.pushCommit()] });
          else if (op === "head") await e.clones.ready("mono", { commits: [], freshMs: MIN });
          else if (op === "sha") await e.clones.fetchSha("mono", "ab".repeat(20));
          else if (op === "start") await e.clones.beforeStart("mono");
          else if (op === "tree") await tree(e, `t${++n}`, e.head);
          else if (op === "remove" && n > 0) {
            e.trees.removeTree({
              tree: join(e.paths.worktreesDir, "mono", `t${n}`),
              root: join(e.paths.worktreesDir, "mono"),
              clone: e.clonePath,
            });
            await e.clones.dropKeep("mono", `t${n}`);
          }
        }
        await e.clones.idle();
        assertCheckoutUntouched(e);
      }),
      { numRuns: 2 },
    );
  });
});
