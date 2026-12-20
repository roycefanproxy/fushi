// The coding tests' shared world (moved from test/coding.test.ts so its journeys run in parallel files):
// a real git repo and remote, the session manager, the desk and the starter, a fake runtime and chat.
// T12 coding sessions (walkthrough docs/m0/walkthroughs/coding.md, journeys a–i), against the fake Agent
// SDK, a fake chat port, a fake code-host pack (its role tools loaded through the pack loader, answered by
// a scripted runner) and a real temporary git repo with a bare `origin`: worktrees are really added and
// removed. Each T12 acceptance clause has a test here: briefs cut to their fields and limits, a new hash
// for a change, a start only from an approved brief with nothing else from the incident, worktrees only in
// registered repos, the owner's checkout never touched (every git command fushid ran is checked), git
// outside `fushi/…` waiting for a tap, a merged MR closing the session and removing its worktree, low disk
// pausing coding sessions, and a further coding session waiting at the cap. Since repo clones
// (repo-clones.md), `mono` names its `remote` and `checkout`: FUSHI's clone is made at setup, and every tree
// is a per-session clone of it under ~/.fushi/worktrees/mono/.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Capabilities,
  OutboundMessage,
  ProgressSummary,
  ProgressView,
} from "../../src/core/adapter/contract.ts";
import type { Brief } from "../../src/core/approvals/brief.ts";
import { actionHash } from "../../src/core/approvals/hash.ts";
import { Approvals } from "../../src/core/approvals/index.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import { resolvePaths } from "../../src/core/config/load.ts";
import { aclSchema, PersonaConfig } from "../../src/core/config/schema.ts";
import type { ToolSpec } from "../../src/core/manifests/schema.ts";
import { loadPacks } from "../../src/core/packs/index.ts";
import { program } from "../../src/core/process/programs.ts";
import { spawnProcess } from "../../src/core/process/spawn.ts";
import { EventHub } from "../../src/core/protocol/hub.ts";
import {
  getSession,
  insertEpisode,
  insertSession,
  insertWorktree,
  updateWorktree,
  worktreesIn,
} from "../../src/core/registry/index.ts";
import { type ChatPort, FUSHI_TOOLS, PersonaMemory, SessionManager } from "../../src/core/sessions/index.ts";
import { declaredTopicPolicy, TopicLinker } from "../../src/core/topics/index.ts";
import {
  type CheckRunner,
  CloneBook,
  Clones,
  CodeHost,
  CodingDesk,
  type CodingDeskOptions,
  DiskGuard,
  dirBytes,
  GIB,
  type GitExec,
  type GitToolRunner,
  LOCKED_GIT_ENV,
  LOCKED_GIT_FLAGS,
  macGitToolRunner,
  RepoSource,
  type SetupPlaces,
  type SetupRunner,
  type StepRun,
  spawnGit,
  Trees,
  Workspace,
} from "../../src/core/workspace/index.ts";
import { MrReviewer } from "../../src/core/workspace/review.ts";
import { claudeRuntime } from "../../src/runtimes/claude/index.ts";
import { ManualClock, waitUntil } from "./clock.ts";
import { type FakeQuery, FakeSdk } from "./fake-sdk.ts";
import { codeHostGitconfig, codeHostRemote, git } from "./gitrepo.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./modules.ts";
import { BUNDLED, IDENTIFIERS, writePack } from "./packs.ts";
import { migratedRegistry } from "./registry.ts";
import { CAPS, dm, OwnerDmLog } from "./sessions-world.ts";
import { FakeWriter, type WriterScript } from "./writers.ts";

/** FUSHI's reviewer finding nothing (clean writers step 5): the world's default. */
export const CLEAN_REVIEW: WriterScript = async (call) => {
  await call("submit", { findings: [] });
};

export const T0 = Date.parse("2026-11-14T09:00:00.000Z");
export const OWNER = "lark:owner";
export const DM = "lark:oc_dm";
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

/** Test-side git (setup and what a coding session would run): never fushid's own commands. */
export { git };

/**
 * The code-host pack: three role tools, placeholder commands (the scripted runner answers them). `mr_open`
 * opens a draft or a ready MR (`draft`); `mr_update` names the MR by the repo's path on the code host and the
 * recorded ID, as a CLI without a git-dir option does.
 */
export const CODEHOST_TOOLS = `tools:
  - name: mr_open
    description: Open a merge request, a draft or ready.
    role: change_open_draft
    args:
      repo: { type: repo }
      branch: { type: pattern, regex: '[a-z0-9._/-]+', maxLen: 200 }
      target: { type: pattern, regex: '[a-z0-9._/-]+', maxLen: 200 }
      title: { type: string, maxLen: 120 }
      description: { type: string, maxLen: 8000, noNewlines: false }
      draft: { type: enum, values: ['true', 'false'] }
    command: [codehost-cli, mr, create, '--git-dir={repo}', '--source={branch}', '--target={target}', '--title={title}', '--body={description}', '{if:draft=true}--draft']
    timeoutMs: 60000
    cap: { bytes: 4096, lines: 20 }
    dataClass: code
    profiles: [owner]
  - name: mr_update
    description: Change a merge request's title, description or draft state.
    role: change_update
    args:
      remotePath: { type: pattern, regex: '[A-Za-z0-9._/~-]+', maxLen: 300 }
      id: { type: pattern, regex: '[0-9]{1,12}', maxLen: 12 }
      title: { type: string, maxLen: 120, optional: true }
      description: { type: string, maxLen: 8000, noNewlines: false, optional: true }
      draft: { type: enum, values: ['true', 'false'], optional: true }
    command: [codehost-cli, mr, update, '--project={remotePath}', '--number={id}', '--title={title}', '--body={description}', '{if:draft=true}--draft', '{if:draft=false}--ready']
    timeoutMs: 60000
    cap: { bytes: 4096, lines: 20 }
    dataClass: code
    profiles: [owner]
  - name: mr_state
    description: An MR's state.
    role: change_status
    args:
      repo: { type: repo }
      url: { type: pattern, regex: 'https://[a-z0-9./_-]+', maxLen: 500 }
    command: [codehost-cli, mr, view, '--git-dir={repo}', '--url={url}']
    timeoutMs: 30000
    cap: { bytes: 4096, lines: 20 }
    dataClass: code
    profiles: [owner]
  - name: build_status
    description: The build status of a commit (aggregate).
    args:
      commit: { type: commit }
    command: [codehost-cli, build, '{commit}']
    timeoutMs: 30000
    cap: { bytes: 4096, lines: 20 }
    dataClass: aggregate
    profiles: [owner, coding]
`;

class Chat implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage }> = [];
  /** Progress-card calls (`progress` worlds only), in order. */
  readonly cards: Array<{ op: "open" | "update" | "close"; view?: ProgressView; summary?: ProgressSummary }> =
    [];
  readonly progress: ChatPort["progress"];
  readonly #progress: boolean;
  constructor(progress = false) {
    this.#progress = progress;
    this.progress = progress
      ? {
          open: async (chatId, view) => {
            this.cards.push({ op: "open", view });
            return { chatId, messageId: `lark:om_card${this.cards.length}`, ref: "card" };
          },
          update: async (_h, view) => {
            this.cards.push({ op: "update", view });
            return true;
          },
          close: async (_h, summary) => {
            this.cards.push({ op: "close", summary });
            return { ok: true as const };
          },
        }
      : undefined;
  }
  capabilities(): Capabilities {
    return { ...CAPS, progressCards: this.#progress ? { minIntervalMs: 0 } : false };
  }
  async send(chatId: string, message: OutboundMessage) {
    this.sent.push({ chatId, message });
    return { ok: true as const, messageId: `lark:om_c${this.sent.length}` };
  }
  async edit() {
    return true;
  }
  texts(): string[] {
    return this.sent.flatMap((s) => (s.message.form === "text" ? [s.message.text] : []));
  }
}

/** A setup runner whose steps answer as scripted, by step name; `"block"` waits for `release` or an abort. */
class FakeSetupRunner implements SetupRunner {
  readonly calls: Array<{ name: string; scriptsOn: boolean; places: SetupPlaces }> = [];
  readonly results = new Map<string, Array<Partial<StepRun> | "block">>();
  #release: Array<() => void> = [];
  script(name: string, ...r: Array<Partial<StepRun> | "block">): void {
    this.results.set(name, [...(this.results.get(name) ?? []), ...r]);
  }
  /** Lets every blocked step end, successfully. */
  release(): void {
    for (const f of this.#release.splice(0)) f();
  }
  async run(
    step: { name: string },
    places: SetupPlaces,
    o: { scriptsOn: boolean; signal?: AbortSignal },
  ): Promise<StepRun> {
    this.calls.push({ name: step.name, scriptsOn: o.scriptsOn, places });
    const base: StepRun = {
      ok: true,
      exitCode: 0,
      timedOut: false,
      aborted: false,
      tail: [],
      deniedHosts: [],
      ms: 1500,
    };
    const r = this.results.get(step.name)?.shift();
    if (r !== "block")
      return {
        ...base,
        ...(r ?? {}),
        ...(r?.ok === false && r.exitCode === undefined ? { exitCode: 1 } : {}),
      };
    return new Promise((resolve) => {
      const aborted = () => resolve({ ...base, ok: false, exitCode: null, aborted: true });
      if (o.signal?.aborted) aborted();
      o.signal?.addEventListener("abort", aborted, { once: true });
      this.#release.push(() => resolve(base));
    });
  }
}

export interface WorldOptions {
  /**
   * Sessions' shell `$TMPDIR` under a short folder in `/tmp`, as a live install's `/tmp/fushi-<uid>`: the CLI's
   * per-command files then fit there (safeguards §2.3, `codingCliTmp`), and `/tmp` is read-denied. Removed at
   * exit.
   */
  shortShellTmp?: boolean;
  /** Extra YAML for the `mono` entry (after `allow`). */
  monoExtra?: string;
  allow?: "read" | "code";
  /** Register mono by the bare repo's path (a folder on this machine, so it loads `read`), not the code host. */
  localRemote?: boolean;
  ignore?: boolean;
  persona?: Record<string, unknown>;
  /** Install the code-host pack (default yes). */
  codehost?: boolean;
  /** The code-host pack's tools.yaml (default `CODEHOST_TOOLS`). */
  codehostTools?: string;
  /** The session chat shows progress cards (`Chat.cards`). */
  progress?: boolean;
  /** More repos.yaml entries after `mono` (the world's folders given). */
  extraYaml?: (p: { root: string; home: string; mono: string; origin: string }) => string | Promise<string>;
  /** Wire the workspace tools (src/core/workspace/workspace.ts) into the session manager. */
  workspace?: boolean;
  /**
   * Answer fushid's git calls in memory instead of spawning `git`: for tests of cards, caps, sandbox options
   * and lifecycle that never run test-side `git` in the created tree.
   */
  fakeGit?: boolean;
  /** How cards mask secrets (the approval store's redactor), for the coding desk's push cards. */
  redact?: (text: string) => string;
  /** Optional `run_checks` runner (defaults to `platformCheckRunner()`, macOS Seatbelt). */
  checkRunner?: CheckRunner;
  /** Optional locked git tool runner (defaults to `testGitToolRunner()`: real Seatbelt on macOS). */
  gitToolRunner?: GitToolRunner;
}

/**
 * Git tool runner for tests: uses real macOS Seatbelt (`macGitToolRunner()`) on `darwin` so every macOS
 * test exercises the real sandbox, and a test-only unsandboxed runner on Linux CI where Seatbelt is absent.
 */
export function testGitToolRunner(): GitToolRunner {
  if (process.platform === "darwin") return macGitToolRunner();
  return {
    async run(req) {
      const gitBin = program("git", (req.baseEnv ?? process.env).PATH);
      const res = await spawnProcess([gitBin, ...LOCKED_GIT_FLAGS, ...req.args], {
        env: { kind: "allowlist" },
        set: { ...LOCKED_GIT_ENV, ...req.env },
        secrets: req.secrets,
        ...(req.baseEnv ? { baseEnv: req.baseEnv } : {}),
        cwd: req.cwd,
        timeoutMs: req.timeoutMs ?? 30_000,
        killGroupOnExit: true,
        ...(req.input !== undefined ? { input: req.input } : {}),
        capture: {
          bytes: req.maxBytes ?? 64 * 1024,
          ...(req.maxLines !== undefined ? { lines: req.maxLines } : {}),
        },
        stderrCapture: { bytes: 4096, lines: 20 },
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return {
        exitCode: res.exitCode,
        signal: res.signal,
        timedOut: res.timedOut,
        aborted: res.aborted,
        stdout: res.stdout.text,
        stdoutTruncated: res.stdout.truncated,
        ...(res.stdout.note ? { stdoutNote: res.stdout.note } : {}),
        ...(res.error !== undefined ? { error: true } : {}),
      };
    },
  };
}

interface WorldTemplate {
  origin: string;
  remote: string;
  mono: string;
  clone: string;
  head: string;
  cloneBytes: number;
}

let cachedTemplate: Promise<WorldTemplate> | undefined;

/** Builds `origin.git`, `mono` and FUSHI's bare clone once per process, then copies them per `world()`. */
function worldTemplate(): Promise<WorldTemplate> {
  if (cachedTemplate) return cachedTemplate;
  cachedTemplate = (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-coding-tpl-")));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const origin = join(dir, "origin.git");
    const remote = codeHostRemote(origin);
    const mono = join(dir, "mono");
    const clone = join(dir, "clone");
    await git(["init", "-q", "--bare", "-b", "master", origin]);
    await git(["init", "-q", "-b", "master", mono]);
    writeFileSync(join(mono, ".gitignore"), ".worktrees/\n");
    mkdirSync(join(mono, "pay"), { recursive: true });
    writeFileSync(join(mono, "pay", "retry.go"), "package pay\n");
    await git(["-C", mono, "add", "."]);
    await git(["-C", mono, "commit", "-qm", "init"]);
    await git(["-C", mono, "remote", "add", "origin", origin]);
    await git(["-C", mono, "push", "-q", "origin", "master"]);
    const head = await git(["-C", mono, "rev-parse", "HEAD"]);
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
    return { origin, remote, mono, clone, head, cloneBytes: dirBytes(clone) };
  })();
  return cachedTemplate;
}

/** In-memory GitExec for worlds that test cards, caps and sandbox options without running real git in trees. */
function makeFakeGit(head: string): GitExec {
  const keepRefs = new Set<string>();
  const trees = new Map<string, { branches: Map<string, string>; baseFiles: Map<string, string> }>();
  const walk = (dir: string, prefix = ""): Map<string, string> => {
    const out = new Map<string, string>();
    if (!existsSync(dir)) return out;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) for (const [k, v] of walk(abs, rel)) out.set(k, v);
      else if (ent.isFile()) out.set(rel, readFileSync(abs, "utf8"));
    }
    return out;
  };
  const subcommand = (args: readonly string[]): [string, string[]] => {
    let i = 0;
    while (i < args.length) {
      if (args[i] === "-c") {
        i += 2;
        continue;
      }
      if (args[i] === "--no-pager" || args[i]?.startsWith("--git-dir=")) {
        i += 1;
        continue;
      }
      break;
    }
    return [args[i] ?? "", args.slice(i + 1)];
  };
  return async (args, r) => {
    const [cmd, rest] = subcommand(args);
    switch (cmd) {
      case "clone": {
        const cloneSrc = rest.at(-2) ?? "";
        const tree = rest.at(-1) ?? "";
        mkdirSync(join(tree, ".git", "objects", "info"), { recursive: true });
        writeFileSync(join(tree, ".git", "objects", "info", "alternates"), `${join(cloneSrc, "objects")}\n`);
        mkdirSync(join(tree, "pay"), { recursive: true });
        writeFileSync(join(tree, "pay", "retry.go"), "package pay\n");
        trees.set(tree, {
          branches: new Map(),
          baseFiles: new Map([["pay/retry.go", "package pay\n"]]),
        });
        return { code: 0, stdout: "", stderr: "" };
      }
      case "config":
      case "fetch":
      case "merge-base":
        return { code: 0, stdout: "", stderr: "" };
      case "switch": {
        const ci = rest.indexOf("-c");
        const branch = ci >= 0 ? rest[ci + 1] : undefined;
        const commit = ci >= 0 ? rest[ci + 2] : undefined;
        if (r.cwd && branch && commit) {
          trees.get(r.cwd)?.branches.set(branch, commit);
          writeFileSync(join(r.cwd, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      case "rev-parse": {
        const spec = rest.at(-1) ?? "";
        const local = /^refs\/heads\/(.+)\^\{commit\}$/.exec(spec);
        if (local?.[1]) {
          const tip = r.cwd ? trees.get(r.cwd)?.branches.get(local[1]) : undefined;
          return tip
            ? { code: 0, stdout: `${tip}\n`, stderr: "" }
            : { code: 128, stdout: "", stderr: "unknown revision" };
        }
        const rem = /^refs\/remotes\/origin\/(.+)\^\{commit\}$/.exec(spec);
        if (rem?.[1]) {
          return rem[1] === "master"
            ? { code: 0, stdout: `${head}\n`, stderr: "" }
            : { code: 128, stdout: "", stderr: "unknown revision" };
        }
        if (
          spec === `${head}^{commit}` ||
          spec === "master^{commit}" ||
          spec === "origin/master^{commit}" ||
          spec === "HEAD"
        )
          return { code: 0, stdout: `${head}\n`, stderr: "" };
        return { code: 128, stdout: "", stderr: "unknown revision" };
      }
      case "update-ref": {
        if (rest[0] === "-d" && rest[1]) keepRefs.delete(rest[1]);
        else if (rest[0]) keepRefs.add(rest[0]);
        return { code: 0, stdout: "", stderr: "" };
      }
      case "for-each-ref": {
        const prefix = rest.at(-1) ?? "";
        if (prefix === "refs/remotes/origin/")
          return { code: 0, stdout: `${head} refs/remotes/origin/master\n`, stderr: "" };
        const matched = [...keepRefs].filter((k) => k.startsWith(prefix));
        return { code: 0, stdout: matched.length ? `${matched.join("\n")}\n` : "", stderr: "" };
      }
      case "status": {
        const state = r.cwd ? trees.get(r.cwd) : undefined;
        if (!r.cwd || !state) return { code: 0, stdout: "", stderr: "" };
        const cur = walk(r.cwd);
        const lines: string[] = [];
        for (const [k, v] of cur) {
          const base = state.baseFiles.get(k);
          if (base === undefined) lines.push(`?? ${k}`);
          else if (base !== v) lines.push(` M ${k}`);
        }
        for (const k of state.baseFiles.keys()) if (!cur.has(k)) lines.push(` D ${k}`);
        return { code: 0, stdout: lines.length ? `${lines.join("\n")}\n` : "", stderr: "" };
      }
      case "rev-list":
        return { code: 0, stdout: "0\n", stderr: "" };
      default:
        throw new Error(`fakeGit: unexpected git command: ${args.join(" ")}`);
    }
  };
}

let seq = 0;
/** The next ID number (shared by every ID a test world makes). */
export const nextSeq = (): number => ++seq;

export async function world(o: WorldOptions = {}) {
  const tpl = await worldTemplate();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-coding-")));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const origin = join(root, "origin.git");
  // mono's registered remote: the code host (the bare `origin`, reached by git through `insteadOf`).
  const remote = o.localRemote ? origin : codeHostRemote(origin);
  codeHostGitconfig(home);
  const mono = join(root, "mono");
  cpSync(tpl.origin, origin, { recursive: true });
  cpSync(tpl.mono, mono, { recursive: true });
  writeFileSync(
    join(mono, ".git", "config"),
    readFileSync(join(mono, ".git", "config"), "utf8").replaceAll(tpl.origin, origin),
  );
  if (o.ignore === false) writeFileSync(join(mono, ".gitignore"), "node_modules/\n");
  const head = tpl.head;
  const paths = resolvePaths(join(home, "fushi"));
  if (o.shortShellTmp) {
    const short = mkdtempSync("/tmp/fsh-");
    process.on("exit", () => rmSync(short, { recursive: true, force: true }));
    paths.shellTmpDir = short;
  }
  mkdirSync(paths.personaDir, { recursive: true });
  const more = o.extraYaml ? await o.extraYaml({ root, home, mono, origin }) : "";
  const reposYaml = (allow: "read" | "code", extra = o.monoExtra ?? "") =>
    `repos:\n  - id: mono\n    remote: ${remote}\n    checkout: ${mono}\n    defaultBranch: master\n    allow: ${allow}\n${extra}${more}`;
  writeFileSync(paths.reposFile, reposYaml(o.allow ?? "code"));
  const db = migratedRegistry(paths.registryFile);
  const book = new CloneBook(db);
  const clock = { now: T0 };
  const now = () => new Date(clock.now);
  const hub = new EventHub(db, { now });
  const audit = new AuditLog(db, { now });
  const mc = new ManualClock();
  const timers = { setTimer: mc.setTimer, clearTimer: mc.clearTimer };
  const approvals = new Approvals({ db, hub, audit, newId: () => `a${++seq}`, ...timers });
  const notices: string[] = [];
  const repos = new RepoSource({
    file: paths.reposFile,
    paths,
    audit,
    notify: (t) => notices.push(t),
    home,
    clones: book,
  });
  const calls: Array<{ args: readonly string[]; cwd?: string; env?: Readonly<Record<string, string>> }> = [];
  const baseGit: GitExec = o.fakeGit
    ? makeFakeGit(head)
    : spawnGit({
        secrets: () => new Map(),
        baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      });
  const trees = new Trees({
    git: (args, r) => {
      calls.push({ args, ...(r.cwd ? { cwd: r.cwd } : {}), ...(r.env ? { env: r.env } : {}) });
      return baseGit(args, r);
    },
    sleep: async () => {},
  });
  const packsHome = join(paths.home, "packs");
  writePack(packsHome, "codehost", {
    "pack.yaml":
      "schemaVersion: 1\nname: codehost\nversion: 1.0.0\ndescription: A code host (test fixture).\n",
    "tools.yaml": o.codehostTools ?? CODEHOST_TOOLS,
  });
  const load = loadPacks({
    names: o.codehost === false ? ["git"] : ["git", "codehost"],
    bundledDir: BUNDLED,
    homeDir: packsHome,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(),
    secrets: [],
    identifiers: IDENTIFIERS,
  });
  assert.deepEqual(load.refused, []);
  const tools: ToolSpec[] = [...load.tools];
  const hostRuns: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const answers: Record<string, (input: Record<string, unknown>) => string> = {};
  const host = new CodeHost({
    tools: () => tools,
    run: async (spec, input) => {
      const i = input as Record<string, unknown>;
      hostRuns.push({ tool: spec.name, input: i });
      const text = answers[spec.role ?? ""]?.(i) ?? "{}";
      return {
        tool: spec.name,
        dataClass: spec.dataClass,
        outcome: "ok",
        text,
        truncated: false,
        exitCode: 0,
        timedOut: false,
      };
    },
  });
  const free = { bytes: 100 * GIB };
  const persona = PersonaConfig.parse(o.persona ?? {});
  const disk = new DiskGuard({ free: () => free.bytes, limits: () => persona.coding });
  const owner = new OwnerDmLog();
  const recorded: GitExec = async (args, r) => {
    calls.push({ args, ...(r.cwd ? { cwd: r.cwd } : {}), ...(r.env ? { env: r.env } : {}) });
    return baseGit(args, r);
  };
  const clones = new Clones({
    db,
    book,
    audit,
    git: recorded,
    paths,
    repos: () => repos.current(),
    everyMinutes: () => repos.fetchConfig().everyMinutes,
    disk: new DiskGuard({ free: () => free.bytes, limits: () => persona.coding }),
    owner,
    out: owner,
    ownerId: () => OWNER,
    now,
  });
  if (o.localRemote) {
    // Tests exercising local-remote seeding and first clone run the real tick.
    await clones.tick();
    await clones.idle();
    owner.sent.length = 0;
  } else {
    // Seed FUSHI's clone from the per-process template instead of running ~14 git spawns per world().
    mkdirSync(paths.reposDir, { recursive: true, mode: 0o700 });
    const cloneDir = join(paths.reposDir, "mono");
    cpSync(tpl.clone, cloneDir, { recursive: true });
    writeFileSync(
      join(cloneDir, "config"),
      readFileSync(join(cloneDir, "config"), "utf8").replaceAll(tpl.remote, remote),
    );
    const at = new Date(T0);
    book.insert({ repoId: "mono", remote, path: cloneDir, at });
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
  }
  const sdk = new FakeSdk();
  const chat = new Chat(o.progress === true);
  let mgr: SessionManager;
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => new Map(),
    knownNames: () => [],
    repos: () => repos.current(),
    audit,
    onApprovalOutcome: (sid, note) => mgr.addNote(sid, note),
  });
  let coding: CodingDesk | undefined;
  const desk = (): CodingDesk => coding as CodingDesk;
  const ws: { current?: Workspace } = {};
  const wsOf = (): Workspace => ws.current as Workspace;
  const linker = new TopicLinker({
    db,
    audit,
    acl: () => aclSchema(LARK_ADAPTERS).parse({ owner: { id: OWNER, tenantId: "lark:t1" }, chats: [] }),
    config: () => persona.topics,
    policy: declaredTopicPolicy(),
    sessions: { addNote: (id, note) => mgr.addNote(id, note) },
    now,
  });
  const mgrOptions = {
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona,
    repos: () => repos.current(),
    // As fushid wires it (owner decision 2026-12-20: checks run only while repos.yaml parses).
    reposInvalid: () => repos.invalid(),
    ...(o.checkRunner ? { checkRunner: o.checkRunner } : {}),
    gitToolRunner: o.gitToolRunner ?? testGitToolRunner(),
    secrets: () => new Map(),
    manifest: () => tools,
    chat,
    runtime: claudeRuntime({ sdk }),
    home,
    baseEnv: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      ACME_API_TOKEN: "t0k3n",
      CODEHOST_TOKEN: "abc",
    },
    killGroup: () => true,
    newId: () => `s${++seq}`,
    now,
    topics: linker,
    ...(o.workspace
      ? {
          workspace: {
            view: (scope) => wsOf().view(scope),
            fetch: (ref, scope, by) => wsOf().fetch(ref, scope, by),
            plan: (input) => wsOf().plan(input),
            planClose: (input) => wsOf().planClose(input),
            card: (input) => wsOf().card(input),
            run: (input, by) => wsOf().run(input, by),
          },
        }
      : {}),
    coding: {
      draftMr: (sid, a, signal, approvalId) => desk().draftMr(sid, a, signal, approvalId),
      updateMr: (sid, a, signal, approvalId) => desk().updateMr(sid, a, signal, approvalId),
      pushBranch: (sid, signal, approved) => desk().pushBranch(sid, signal, approved),
      pushCard: (sid, o) => desk().pushCard(sid, o),
      mrCard: (sid) => desk().mrCard(sid),
      mrReview: (sid, tool, o) => desk().mrReview(sid, tool, o),
      pushReview: (sid, o) => desk().pushReview(sid, o),
      draftCheck: (sid, a) => desk().draftCheck(sid, a),
      updateCheck: (sid, a) => desk().updateCheck(sid, a),
      requestSetup: (sid) => desk().requestSetup(sid),
      closed: (sid, by) => desk().closed(sid, by),
      cardLines: (sid) => desk().cardLines(sid),
      docHosts: () => persona.sessions.docHosts,
      repoHosts: (id) => repos.get(id)?.hosts ?? [],
      repoWritable: (id) => repos.get(id)?.writable ?? [],
      touched: (sid) => desk().touched(sid),
      commitsSince: (sid, from) => desk().commitsSince(sid, from),
    },
    ...timers,
  } satisfies ConstructorParameters<typeof SessionManager>[0];
  mgr = new SessionManager(mgrOptions);
  const runner = new FakeSetupRunner();
  const deskNotes: Array<{ sid: string; note: string }> = [];
  const reviewerModel = new FakeWriter(CLEAN_REVIEW);
  const deskOptions: CodingDeskOptions = {
    db,
    hub,
    audit,
    repos,
    trees,
    clones,
    host,
    disk,
    sessions: {
      start: (spec) => mgr.start(spec),
      kill: (sid, by, emit) => mgr.kill(sid, by, emit),
      setCodingHold: (held, reason) => mgr.setCodingHold(held, reason),
      addNote: (sid, note) => {
        deskNotes.push({ sid, note });
        mgr.addNote(sid, note);
      },
    },
    owner,
    dmLine: (text, replyTo) => owner.line(text, replyTo),
    out: owner,
    ownerId: () => OWNER,
    config: () => ({ maxCodingSessions: persona.sessions.maxCodingSessions, coding: persona.coding }),
    personaPrefix: "fushi/",
    reviewsDir: join(paths.home, "reviews"),
    // Clean writers step 5: FUSHI's reviewer, scripted (`reviewerModel.script`): clean unless a test says.
    reviewer: new MrReviewer({ model: reviewerModel, audit, now }),
    ...(o.redact ? { redact: o.redact } : {}),
    setup: { runner, git: baseGit, cachesDir: paths.cachesDir, home, fushiHome: paths.home },
    now,
    newId: (p) => `${p}${String(++seq).padStart(5, "0")}`,
  };
  coding = new CodingDesk(deskOptions);
  ws.current = new Workspace({
    repos,
    clones,
    coding: {
      treeFacts: () => desk().treeFacts(),
      closeTree: (id, by) => desk().closeTree(id, by),
    },
    reposFile: paths.reposFile,
    fushiHome: paths.home,
    home,
    internalHosts: () => persona.sessions.internalHosts,
    sessionWritable: () => [paths.sessionsDir, paths.shellTmpDir, paths.worktreesDir],
    now,
  });
  return {
    /** The workspace tools' service (wired into the manager with `workspace: true`). */
    workspace: ws.current,
    runner,
    deskNotes,
    /** A second desk on the same registry: fushid after a restart. */
    newDesk: () => new CodingDesk(deskOptions),
    /** A fresh SessionManager on the same registry (empty in-memory Live state): fushid after a restart. */
    newManager: () => new SessionManager(mgrOptions),
    root,
    home,
    mono,
    origin,
    /** mono's registered remote: `origin` as a code-host URL. */
    remote,
    head,
    paths,
    db,
    hub,
    audit,
    approvals,
    repos,
    calls,
    trees,
    clones,
    book,
    tools,
    hostRuns,
    answers,
    /** FUSHI's reviewer's model (clean writers step 5): set `script` to have it find things. */
    reviewerModel,
    free,
    persona,
    owner,
    sdk,
    chat,
    mgr,
    memory,
    coding,
    clock,
    /** The manager's timers (the interrupt grace, the warm window). */
    timers: mc,
    reposYaml,
    notices,
  };
}
export type World = Awaited<ReturnType<typeof world>>;

let bn = 0;
/** The number the next approved brief gets (`b<n>`). */
export const nextBriefNumber = (): number => bn + 1;
export const brief = (over: Partial<Brief> = {}): Brief => ({
  goal: "fix",
  repoId: "mono",
  base: "master",
  evidence: ["5xx from retries doubling on timeout, dashboard https://metrics.example/d/1"],
  scope: "checkout retry timeout: retry once, not twice",
  acceptanceTests: "go test ./pay/...",
  ...over,
});

/**
 * A brief stored and approved as T10 would, then handed to the coding desk. Its approval records whether the
 * drafting session had read outside content (`outside`, safeguards §4: then the coding session starts marked).
 */
export async function approve(
  w: World,
  b: Brief = brief(),
  o: { outside?: boolean } = {},
): Promise<{ briefId: string; line: string }> {
  const briefId = `b${++bn}`;
  w.db
    .prepare(
      `INSERT INTO briefs (brief_id, hash, goal, repo_id, base, evidence, suspected_location, scope, paths,
         acceptance_tests, topic_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`,
    )
    .run(
      briefId,
      actionHash({ kind: "brief", brief: { ...b, scope: `${b.scope} ${briefId}` } }),
      b.goal,
      b.repoId,
      b.base,
      JSON.stringify(b.evidence),
      b.suspectedLocation ?? null,
      b.scope,
      // A brief's scope (clean writers step 3); none: a brief from before scopes (its scope the whole repo).
      b.paths ? JSON.stringify(b.paths) : null,
      b.acceptanceTests,
      b.topicId ?? null,
      new Date(w.clock.now).toISOString(),
    );
  const at = new Date(w.clock.now).toISOString();
  if (!getSession(w.db, "s-drafter")) {
    insertEpisode(w.db, { episodeId: "e-drafter", chatId: DM, at: new Date(w.clock.now) });
    insertSession(w.db, {
      sessionId: "s-drafter",
      chatId: DM,
      episodeId: "e-drafter",
      profile: "owner",
      model: "m",
      cwd: "/",
      dial: "relaxed",
      at: new Date(w.clock.now),
    });
  }
  const action = { kind: "brief", brief: b };
  w.db
    .prepare(
      `INSERT INTO approvals (approval_id, kind, session_id, chat_id, reason, action, action_hash, outside_content,
         brief_id, status, requested_at, expires_at, decided_at, decided_via)
       VALUES (?, 'brief', 's-drafter', ?, 'a brief', ?, ?, ?, ?, 'approved', ?, ?, ?, 'chat')`,
    )
    .run(
      `a-${briefId}`,
      DM,
      JSON.stringify(action),
      actionHash(action),
      o.outside ? 1 : 0,
      briefId,
      at,
      at,
      at,
    );
  const line = await w.coding.start({
    briefId,
    brief: b,
    approvalId: `a-${briefId}`,
    sessionId: "s-drafter",
  });
  return { briefId, line };
}

/** The coding session of the newest active worktree, its query and row. */
export async function session(w: World, i = -1) {
  const rows = worktreesIn(w.db, ["active", "paused"]);
  const row = rows.at(i);
  assert.ok(row?.sessionId, "an active coding session");
  await waitUntil(() => w.sdk.queries.some((q) => q.options.cwd === row.path));
  const q = w.sdk.queries.filter((x) => x.options.cwd === row.path).at(-1) as FakeQuery;
  return { row, q, sid: row.sessionId };
}

/**
 * A coding session in a tree of the checkout layout (repo-clones Q5: opened before its repo moved to FUSHI's
 * clone): a worktree of the owner's `.git` in the checkout's ignored `.worktrees/` folder, its row resumed as
 * fushid would after a restart (the session manager starts it on the row's tree).
 */
export async function checkoutSession(w: World): Promise<{ q: FakeQuery; sid: string; tree: string }> {
  const tree = join(w.mono, ".worktrees", "fushi-legacy");
  await git(["-C", w.mono, "worktree", "add", "-q", "-b", "fushi/legacy", tree]);
  w.db
    .prepare(
      "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, status, created_at) VALUES ('b-legacy', ?, 'fix', 'mono', 'master', 'retry', 'tests pass', 'approved', ?)",
    )
    .run("f".repeat(64), new Date(w.clock.now).toISOString());
  const row = insertWorktree(w.db, {
    worktreeId: "w-legacy",
    repoId: "mono",
    briefId: "b-legacy",
    approvalId: "a-legacy",
    subject: "legacy",
    path: tree,
    branch: "fushi/legacy",
    base: "master",
    state: "creating",
    at: new Date(w.clock.now),
    layout: "checkout",
  });
  updateWorktree(w.db, row.worktreeId, { state: "active", baseCommit: w.head });
  const first = dm("brief b-legacy: fix the retry");
  const sid = w.mgr.start({
    episodeId: "e-legacy",
    chatId: first.chatId,
    profile: "coding",
    first: [first],
    coding: { briefId: "b-legacy", repoId: "mono", worktree: tree, branch: "fushi/legacy" },
  });
  updateWorktree(w.db, row.worktreeId, { sessionId: sid });
  await waitUntil(() => w.sdk.queries.some((q) => q.options.cwd === tree && q.prompts.length > 0));
  const q = w.sdk.queries.filter((x) => x.options.cwd === tree).at(-1) as FakeQuery;
  return { q, sid, tree };
}

/** What the coding session does in its worktree: a change, a commit, the push of its own branch. */
export async function commitAndPush(path: string, branch: string): Promise<string> {
  writeFileSync(join(path, "pay", "retry.go"), "package pay\n// retry once\n");
  await git(["-C", path, "commit", "-qam", "fix: retry once on timeout"]);
  await git(["-C", path, "push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return git(["-C", path, "rev-parse", "HEAD"]);
}

/** fushid's minute tick, `minutes` times, the clock moving a minute before each. */
export async function ticks(w: World, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    w.clock.now += MIN;
    await w.coding.tick();
  }
}

export const promptText = (q: FakeQuery, i = 0): string => {
  const c = q.prompts[i]?.message.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

/** No git command fushid ran names the owner's checkout as `-C`, `--work-tree` (or GIT_WORK_TREE) or working folder. */
export function assertCheckoutUntouched(w: World): void {
  assert.ok(w.calls.length > 0);
  for (const c of w.calls) {
    assert.notEqual(c.cwd, w.mono, `cwd of ${c.args.join(" ")}`);
    assert.notEqual(c.env?.GIT_WORK_TREE, w.mono, `GIT_WORK_TREE of ${c.args.join(" ")}`);
    c.args.forEach((a, i) => {
      if (a === "-C") assert.notEqual(c.args[i + 1], w.mono, c.args.join(" "));
      assert.ok(!a.startsWith("--work-tree"), c.args.join(" "));
    });
    assert.ok(c.args.includes("core.hooksPath=/dev/null"), "hooks off");
    assert.ok(c.args.includes("core.fsmonitor=false"), "fsmonitor off");
  }
}
