// T7 sessions against a fake Agent SDK: profiles, the one filesystem list, the Bash time limit and the
// PreToolUse guard. The world is test/support/sessions-world.ts; the sessions tests are split over
// test/sessions-*.test.ts so their files run in parallel.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { EventMessage } from "../protocol/v1.ts";
import { APPROVAL_TTL_MS } from "../src/core/approvals/index.ts";
import { PersonaConfig, type ResolvedRepo } from "../src/core/config/schema.ts";
import { getSession } from "../src/core/registry/index.ts";
import { expandPaths, fileToolRules, realPathOf } from "../src/core/sessions/fspaths.ts";
import { FLOOR_REASON, Guard, NO_PROCESS } from "../src/core/sessions/index.ts";
import { claudeToolHooks, GUARD_TIMEOUT_S, sessionEnv } from "../src/runtimes/claude/index.ts";
import { init, success, until } from "./support/fake-sdk.ts";
import { LARK_NEVER } from "./support/modules.ts";
import { auditCount } from "./support/registry.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import {
  AT,
  DM,
  dm,
  evs,
  finish,
  grp,
  type Harness,
  harness,
  markOwner,
  OWNER,
  promptText,
  restarted,
  started,
} from "./support/sessions-world.ts";

describe("sessions: profiles", () => {
  it("owner: explicit built-ins, project settings only, default permissions, auto memory off, sandbox on", async () => {
    const h = harness({
      persona: {
        sessions: {
          internalHosts: ["corp.example", "npm.corp.example", "wiki.other.example"],
          // The network floor (safeguards §3): only private hosts reach the sandbox; a multi-tenant one is
          // denied even under a private pattern; an unclassified one is left out.
          hostKinds: { private: ["corp.example"], multiTenant: ["npm.corp.example"] },
        },
      },
    });
    const { q } = await started(h, "e1", dm("hi"));
    const o = q.options;
    assert.deepEqual(o.tools, [
      "Bash",
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
      "Agent",
      "Skill",
      "TodoWrite",
      "ToolSearch",
      "LSP",
    ]);
    assert.deepEqual(o.settingSources, ["project"]);
    assert.equal(o.permissionMode, "default");
    assert.equal(o.permissionPrompts, "host");
    assert.equal(o.cwd, h.paths.personaDir);
    // The persona's project settings and skills load; the CLAUDE.md files above its folder (the owner's
    // own `~/.claude/CLAUDE.md`) don't.
    const excludes = (o.settings as { claudeMdExcludes?: string[] }).claudeMdExcludes ?? [];
    assert.ok(excludes.includes(join(dirname(h.paths.personaDir), "CLAUDE.md")));
    assert.ok(excludes.includes("/.claude/CLAUDE.md"));
    assert.ok(!excludes.some((e) => e.startsWith(`${h.paths.personaDir}/`)));
    assert.equal(o.strictMcpConfig, true);
    assert.deepEqual(Object.keys(o.mcpServers ?? {}), ["fushi"]);
    // Nothing pre-allowed: the guard decides every call, its `canUseTool` backstop behind it (a bare
    // `allowedTools` entry would skip the backstop, which the SDK warns about as CLAUDE_SDK_CAN_USE_TOOL_SHADOWED).
    assert.deepEqual(o.allowedTools, []);
    assert.equal(typeof o.canUseTool, "function");
    assert.deepEqual(q.toolNames(), [
      "reply",
      "post_to_group",
      "remember",
      "recall",
      "forget",
      "undo",
      "tidy",
      "session_note",
      "misrouted",
      "workspace_request",
    ]);
    // Skills and packs: an explicit list (none without a skill set), never "all"; no synced or shell skills.
    assert.deepEqual(o.skills, []);
    assert.deepEqual(Object.keys(o.agents ?? {}), ["code-search"]);
    assert.deepEqual([o.model, o.fallbackModel, o.effort, o.maxTurns], ["opus", "sonnet", "high", 80]);
    assert.deepEqual(o.thinking, { type: "adaptive" });
    assert.deepEqual(
      [o.includePartialMessages, o.persistSession, o.perTaskStopAffordance],
      [true, true, false],
    );
    assert.deepEqual(o.plugins, []);
    const settings = o.settings as {
      autoMemoryEnabled: boolean;
      autoDreamEnabled: boolean;
      permissions: { deny: string[] };
    };
    assert.equal(settings.autoMemoryEnabled, false);
    assert.equal(settings.autoDreamEnabled, false);
    assert.equal((o.settings as Record<string, unknown>).syncClaudeAiSkills, false);
    assert.equal((o.settings as Record<string, unknown>).disableSkillShellExecution, true);
    assert.ok(settings.permissions.deny.includes(`Edit(/${h.paths.aclFile})`));
    assert.ok(settings.permissions.deny.includes(`Read(/${h.paths.secretsDir}/**)`));
    assert.ok(settings.permissions.deny.includes(`Edit(/${h.paths.memoryDir}/**)`));
    const sb = o.sandbox as {
      enabled: boolean;
      failIfUnavailable: boolean;
      allowUnsandboxedCommands: boolean;
      filesystem: { denyRead: string[]; denyWrite: string[] };
      network: { allowedDomains: string[]; strictAllowlist: boolean };
    };
    assert.deepEqual([sb.enabled, sb.failIfUnavailable, sb.allowUnsandboxedCommands], [true, true, false]);
    assert.ok(sb.filesystem.denyRead.includes(h.paths.secretsDir));
    assert.ok(sb.filesystem.denyWrite.includes(h.paths.runDir));
    // The owner's whole Claude Code folder is never writable (2026-11-18), its projects' memory with it.
    assert.ok(sb.filesystem.denyWrite.includes(join(h.home, ".claude")));
    assert.deepEqual(sb.network, {
      allowedDomains: ["corp.example", "*.corp.example"],
      deniedDomains: ["npm.corp.example", "*.npm.corp.example"],
      strictAllowlist: true,
    });
    const sp = o.systemPrompt as { type: string; preset: string; snapshot: boolean };
    assert.deepEqual([sp.type, sp.preset, sp.snapshot], ["preset", "claude_code", true]);
    assert.equal(typeof o.spawnClaudeCodeProcess, "function");
    assert.equal(o.env?.CLAUDE_CONFIG_DIR, join(h.home, "fushi", "claude"));
    // The PreToolUse guard fails closed and waits as long as an approval may.
    const guard = o.hooks?.PreToolUse?.[0];
    assert.equal(guard?.onFailure, "block");
    assert.equal(guard?.timeout, GUARD_TIMEOUT_S);
    assert.ok((guard?.timeout ?? 0) > APPROVAL_TTL_MS / 1000);
    for (const e of [
      "PostToolUse",
      "PostToolUseFailure",
      "SessionStart",
      "PreCompact",
      "PostCompact",
      "SubagentStart",
      "SubagentStop",
    ]) {
      assert.ok(o.hooks?.[e as "PostToolUse"]?.length, e);
    }
  });

  it("group: no built-ins, no shell or file tools, no memory tools, dontAsk, no settings, a custom prompt", async () => {
    const h = harness();
    const { q } = await started(h, "g1", grp("p99?"));
    const o = q.options;
    assert.deepEqual(o.tools, []);
    assert.deepEqual(o.settingSources, []);
    assert.equal(o.permissionMode, "dontAsk");
    assert.deepEqual(o.allowedTools, [
      "mcp__fushi__reply",
      "mcp__fushi__session_note",
      "mcp__fushi__misrouted",
    ]);
    // dontAsk never asks: no `canUseTool`, which could never be called (and would only draw the SDK's warning).
    assert.equal(o.canUseTool, undefined);
    assert.deepEqual(q.toolNames(), ["reply", "session_note", "misrouted"]);
    assert.deepEqual(o.skills, []);
    assert.deepEqual(o.agents, {});
    assert.deepEqual(o.additionalDirectories, []);
    assert.deepEqual([o.model, o.fallbackModel, o.effort, o.maxTurns], ["sonnet", undefined, "medium", 30]);
    assert.match(o.cwd ?? "", /sessions\/s\d+\/cwd$/);
    assert.ok(existsSync(o.cwd ?? ""));
    const settings = o.settings as { autoMemoryEnabled: boolean; permissions: { deny: string[] } };
    assert.equal(settings.autoMemoryEnabled, false);
    for (const t of ["Bash", "Read", "Edit", "Write", "WebFetch"])
      assert.ok(settings.permissions.deny.includes(t), t);
    assert.equal((o.systemPrompt as { type: string }).type, "custom");
    // Allowlisted environment: basics only, never the owner's other variables or a secret; FUSHI's own
    // config folder, session-state events (their `idle` ends a turn) and the run's tag.
    assert.deepEqual(Object.keys(o.env ?? {}).sort(), [
      "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS",
      "CLAUDE_CODE_TMPDIR",
      "CLAUDE_CONFIG_DIR",
      "FUSHI_RUN",
      "HOME",
      "PATH",
    ]);
    assert.equal(o.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, "1");
    assert.match(o.env?.FUSHI_RUN ?? "", /^[0-9a-f]{16}\.[0-9a-f]{32}$/);
    // The CLI's temp folder (its Bash `$TMPDIR`) lives in the session's own scratch, not a shared /tmp one.
    assert.match(o.env?.CLAUDE_CODE_TMPDIR ?? "", /sessions\/s\d+\/tmp$/);
    // Every turn goes in as client-composed text with the sender's words marked as data.
    assert.equal(q.prompts[0]?.client_composed, true);
    assert.match(promptText(q), /<<<data: message from lark:alice/);
  });

  it("coding: worktree cwd, no repo config (settingSources []), its FUSHI memory as auto memory, narrow writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-code-"));
    const gitDir = join(root, "repo", ".git");
    mkdirSync(gitDir, { recursive: true });
    const home = join(root, "home");
    const repo: ResolvedRepo = {
      id: "shop",
      name: "shop",
      groupRead: true,
      gitDir,
      checkout: join(root, "repo"),
      ownerGitDir: gitDir,
      defaultBranch: "master",
      worktreeDir: join(root, "repo", ".worktrees"),
      branchPrefix: "fushi/",
      allow: "code",
      readOwnerMemory: true,
      worktreeName: "{prefix}-{subject}",
      writable: [],
      hosts: [],
      memoryDir: join(home, "fushi", "personas", "fushi", "repos", "shop", "memory"),
    };
    const h = harness({ repos: [repo], home });
    h.db
      .prepare(
        "INSERT INTO briefs (brief_id, hash, goal, repo_id, base, scope, acceptance_tests, created_at) VALUES ('b1', ?, 'fix', 'shop', 'master', 'retry', 'tests pass', ?)",
      )
      .run("f".repeat(64), AT);
    const worktree = join(root, "repo", ".worktrees", "fushi-retry");
    const sid = h.mgr.start({
      episodeId: "c1",
      chatId: DM,
      profile: "coding",
      first: [dm("brief B1: fix the retry")],
      coding: { briefId: "b1", repoId: "shop", worktree, branch: "fushi/retry" },
    });
    await until(() => h.sdk.queries.length === 1);
    const o = h.sdk.last.options;
    assert.equal(o.cwd, worktree);
    // Skills and packs: nothing from the repo's checkout or `.claude/` configures a coding session.
    assert.equal(o.projectConfigRoot, undefined);
    assert.deepEqual(o.settingSources, []);
    assert.deepEqual(o.skills, []);
    assert.equal(o.permissionMode, "default");
    assert.deepEqual(o.allowedTools, []);
    assert.equal(typeof o.canUseTool, "function");
    assert.ok(!(o.tools as string[]).includes("WebSearch"));
    assert.ok((o.tools as string[]).includes("Bash"));
    assert.deepEqual([o.model, o.effort, o.maxTurns], ["opus", "high", 300]);
    const settings = o.settings as {
      autoMemoryEnabled: boolean;
      autoMemoryDirectory: string;
      autoDreamEnabled: boolean;
      permissions: { deny: string[] };
    };
    assert.deepEqual(
      [settings.autoMemoryEnabled, settings.autoMemoryDirectory, settings.autoDreamEnabled],
      [true, repo.memoryDir, false],
    );
    // Never the owner's checkout outside its tree (here its `.git`, the checkout's one other entry), and no
    // rule over the checkout as a whole: the CLI's deny would win over the tree's every edit.
    assert.ok(settings.permissions.deny.includes(`Edit(/${gitDir}/**)`), "never the owner's checkout");
    assert.ok(!settings.permissions.deny.includes(`Edit(/${join(root, "repo")}/**)`), "but its own tree");
    const fs = (o.sandbox as { filesystem: { allowWrite: string[] } }).filesystem;
    // Each as configured and as its real path (the temp folder is a symlink on macOS).
    assert.deepEqual(
      fs.allowWrite,
      expandPaths([
        worktree,
        gitDir,
        join(h.paths.sessionsDir, sid, "tmp"),
        join(h.paths.shellTmpDir, sid.replace(/[^A-Za-z0-9]/g, "")),
        repo.memoryDir,
      ]),
    );
    // Unix sockets only in its own $TMPDIR; localhost ports closed (no allowLocalBinding: they would
    // reach every local service).
    const net = (o.sandbox as { network: Record<string, unknown> }).network;
    assert.deepEqual(
      net.allowUnixSockets,
      expandPaths([join(h.paths.shellTmpDir, sid.replace(/[^A-Za-z0-9]/g, ""))]),
    );
    assert.equal(net.allowLocalBinding, undefined);
    // Safeguards §2.3: never the owner's own Claude Code memory for the repo, even with `readOwnerMemory`
    // (retired, ignored).
    assert.ok(
      !(o.additionalDirectories ?? []).some((d) =>
        d.endsWith(`${join(root, "repo").replaceAll("/", "-")}/memory`),
      ),
    );
    assert.deepEqual(h.sdk.last.toolNames(), ["reply", "session_note"]);
    // The brief goes in as written, not client-composed.
    await until(() => h.sdk.last.prompts.length === 1);
    assert.equal(h.sdk.last.prompts[0]?.client_composed, undefined);
    // Its own repo memory is writable through Write and diffed; anywhere else in the runtime home is the floor.
    const q = h.sdk.last;
    const mem = await q.pre("Write", { file_path: join(repo.memoryDir, "retry.md"), content: "x" }, "tw1");
    assert.equal(mem.permissionDecision, "allow");
    // The diff comes from the folder at the turn's end (T12 G6), however the file was written.
    mkdirSync(repo.memoryDir, { recursive: true });
    writeFileSync(join(repo.memoryDir, "retry.md"), "x");
    q.emit(init("sdk-c1"), success());
    await until(() => h.db.prepare("SELECT 1 FROM memory_writes").get() !== undefined);
    const w = h.db.prepare("SELECT scope, fact_id FROM memory_writes").get() as {
      scope: string;
      fact_id: string;
    };
    assert.deepEqual({ ...w }, { scope: "repo:shop", fact_id: "retry" });
    const other = await q.pre("Write", { file_path: join(h.paths.memoryDir, "x.md"), content: "x" }, "tw2");
    assert.equal(other.permissionDecision, "deny");
  });

  it("[mac] manifest tools join the profiles they list, always loaded, and a risky one is classified risky", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const manifest = `tools:
  - name: acme_stats
    description: Query a metric.
    args:
      metric: { type: string, maxLen: 100, description: The metric. }
    command: [echo, "{metric}"]
    timeoutMs: 30000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group]
  - name: restart_pod
    description: Restart a pod.
    args:
      pod: { type: string, maxLen: 100 }
    command: [echo, "{pod}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner]
    risky: true
  - name: log_lines
    description: Raw log lines.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;
    const h = harness({ manifest });
    const { q: owner } = await started(h, "e1", dm("hi"));
    assert.ok(owner.toolNames().includes("acme_stats") && owner.toolNames().includes("restart_pod"));
    const r = await owner.tool("acme_stats", { metric: "p99" });
    assert.match(r.text, /^\[aggregate\]\np99/);
    // User-level data marks the session (aggregate data doesn't: the next test).
    const sid = h.mgr.sessionOf("e1")?.sessionId as string;
    await markOwner(h, owner, sid);
    assert.deepEqual(getSession(h.db, sid)?.outsideSources, ["user-level data from mcp__fushi__log_lines"]);
    // Safeguards §4 step 4: the next call is refused while the process restarts in the tainted variant.
    const cut = await owner.pre("mcp__fushi__restart_pod", { pod: "a" }, "rp0");
    assert.match(String(cut.permissionDecisionReason), /FUSHI is restarting it/);
    const next = await restarted(h, owner, sid);
    const pending = next.pre("mcp__fushi__restart_pod", { pod: "a" }, "rp1");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const a = h.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    assert.ok(a?.riskReasons[0]?.startsWith("manifest:"));
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "console", "console");
    assert.equal((await pending).permissionDecision, "deny");
    const { q: group } = await started(h, "g1", grp("p99?"));
    assert.ok(group.toolNames().includes("acme_stats") && !group.toolNames().includes("restart_pod"));
  });

  it("a risky manifest tool's card is fushid's own: who it acts as, then each argument whole; too long, refused", async () => {
    const manifest = `tools:
  - name: doc_note
    description: Add a note to a doc.
    args:
      doc: { type: pattern, regex: "[A-Za-z0-9]{3,32}", maxLen: 32 }
      content: { type: string, maxLen: 9000, noNewlines: false, noFileRef: true }
    command: [echo, --as=bot, "--doc={doc}", "--content={content}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
    risky: true
`;
    const h = harness({ manifest });
    const { q } = await started(h, "e1", dm("add a note"));
    const long = await q.pre("mcp__fushi__doc_note", { doc: "AbCd", content: "x\n".repeat(4000) }, "n0");
    assert.equal(long.permissionDecision, "deny");
    assert.match(String(long.permissionDecisionReason), /too long to show whole on its card/);
    assert.equal(h.approvals.list({ status: "pending" }, undefined, 10).length, 0, "no card for it");
    const pending = q.pre("mcp__fushi__doc_note", { doc: "AbCd", content: "one\ntwo" }, "n1");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const a = h.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    assert.equal(
      a?.action.detail,
      "doc_note acts as --as=bot and reaches no host.\n\ndoc: AbCd\ncontent (7 characters, 2 lines):\n  one\n  two",
    );
    assert.equal(a?.action.summary, "doc_note, as --as=bot");
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "console", "console");
    const ok = await pending;
    assert.equal(ok.permissionDecision, "allow");
    assert.deepEqual(
      ok.updatedInput,
      { doc: "AbCd", content: "one\ntwo" },
      "exactly the input the card showed",
    );
  });
});

describe("sessions: one filesystem list for Bash and the file tools (T7)", () => {
  it("every sandbox entry is emitted as configured and as its real path; the deny rules come from the same lists", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("hi"));
    const o = q.options;
    const fs = (
      o.sandbox as { filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[] } }
    ).filesystem;
    const scratch = join(h.paths.sessionsDir, sid, "tmp");
    // The session's shell $TMPDIR (profiles.ts `bashTmpdir`).
    const shell = join(h.paths.shellTmpDir, basename(dirname(scratch)).replace(/[^A-Za-z0-9]/g, ""));
    // Not the owner's home (2026-11-18): its own places; a write elsewhere asks for a grant. Safeguards §3:
    // not the shared /tmp (either form) or the process's $TMPDIR either.
    assert.deepEqual(fs.allowWrite, expandPaths([scratch, shell]));
    assert.ok(!fs.allowWrite.includes("/tmp") && !fs.allowWrite.includes("/private/tmp"));
    if (process.env.TMPDIR) assert.ok(!fs.allowWrite.includes(process.env.TMPDIR));
    assert.ok(fs.allowWrite.includes(realpathSync(scratch)));
    for (const list of [fs.denyWrite, fs.denyRead])
      for (const p of list) assert.ok(list.includes(realPathOf(p)), p);
    assert.ok(fs.denyRead.includes(realPathOf(h.paths.secretsDir)));
    // Safeguards §4: FUSHI's own records are no session's to read.
    for (const p of [
      h.paths.registryDir,
      h.paths.backupsDir,
      h.paths.logsDir,
      h.paths.evalsDir,
      h.paths.claudeConfigDir,
    ])
      assert.ok(fs.denyRead.includes(p) && fs.denyRead.includes(realPathOf(p)), p);
    const deny = (o.settings as { permissions: { deny: string[] } }).permissions.deny;
    // The Claude config folder's deny is the guard's alone: the session's own tool results stay readable.
    assert.deepEqual(deny, fileToolRules(fs, expandPaths([h.paths.claudeConfigDir])));
    assert.ok(!deny.some((r) => r.startsWith("Read(") && r.includes(h.paths.claudeConfigDir)));
  });

  it("file tools are held to the sandbox's allowWrite: create via Write and delete via Bash can't diverge", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("make a test file"));
    const scratch = join(h.paths.sessionsDir, sid, "tmp");
    assert.equal(
      (await q.pre("Write", { file_path: join(scratch, "a.txt"), content: "x" }, "w0")).permissionDecision,
      "allow",
    );
    // Safeguards §3: the shared /tmp is no session's: a write there is refused like any outside place.
    const tmp = await q.pre("Write", { file_path: "/tmp/fushi-test.txt", content: "x" }, "w1");
    assert.equal(tmp.permissionDecision, "deny");
    assert.match(String(tmp.permissionDecisionReason), /outside the folders/);
    const outside = await q.pre("Write", { file_path: "/etc/fushi-test.txt", content: "x" }, "w4");
    assert.equal(outside.permissionDecision, "deny");
    assert.match(String(outside.permissionDecisionReason), /outside the folders/);
    // A symlink in the home that points outside every writable place: the sandbox would refuse the real path,
    // so does the guard. Not a temp folder: with $TMPDIR under /tmp it would be writable (a coding session's).
    symlinkSync("/etc", join(h.home, "away"));
    const viaLink = await q.pre("Write", { file_path: join(h.home, "away", "x.txt"), content: "x" }, "w5");
    assert.equal(viaLink.permissionDecision, "deny");
    // The sandbox denies all of ~/Library/LaunchAgents, so Write does too, with no approval to ask for.
    const agent = join(h.home, "Library", "LaunchAgents", "com.example.x.plist");
    assert.equal((await q.pre("Write", { file_path: agent, content: "x" }, "w6")).permissionDecision, "deny");
    assert.equal(h.approvals.list({ status: "pending" }, undefined, 10).length, 0);
    // Reading a denied folder by its real path is refused too.
    mkdirSync(h.paths.secretsDir, { recursive: true });
    const secret = join(realpathSync(h.paths.secretsDir), "x");
    assert.equal((await q.pre("Read", { file_path: secret }, "r1")).permissionDecision, "deny");
  });
});

describe("sessions: the Bash time limit per profile (T10)", () => {
  it("owner and coding get their own limit in Claude Code's env and the guard's cap, background calls included", async () => {
    const h = harness({ persona: { sessions: { bashTimeoutSeconds: { owner: 90, coding: 300 } } } });
    // Plain `ls` stays clean (even though the guard injects its default timeout); calls carrying `timeout`
    // or `run_in_background` mark the session (2026-12-20), so each runs in its own episode here.
    const { q: plain } = await started(h, "e-plain", dm("hi"));
    assert.deepEqual(
      [plain.options.env?.BASH_DEFAULT_TIMEOUT_MS, plain.options.env?.BASH_MAX_TIMEOUT_MS],
      ["90000", "90000"],
    );
    const plainD = await plain.pre("Bash", { command: "ls" }, "bp");
    assert.equal(plainD.permissionDecision, "allow");
    assert.equal((plainD.updatedInput as { timeout: number }).timeout, 90_000);
    for (const [i, input] of [
      { command: "ls", timeout: 900_000 },
      { command: "ls", run_in_background: true },
      { command: "ls", run_in_background: true, timeout: 600_000 },
    ].entries()) {
      const { q } = await started(h, `e${i}`, dm("hi"));
      const d = await q.pre("Bash", input, `b${i}`);
      assert.equal(d.permissionDecision, "allow");
      assert.equal((d.updatedInput as { timeout: number }).timeout, 90_000, JSON.stringify(input));
    }
    const { q: qSmall } = await started(h, "e-small", dm("hi"));
    const small = await qSmall.pre("Bash", { command: "ls", timeout: 5_000 }, "b9");
    const ran = small.updatedInput as { command: string; timeout: number };
    assert.equal(ran.timeout, 5_000, "a shorter timeout is left alone");
    // Every command runs with the session's own $TMPDIR set first (guard.ts `withTmpdir`), then waits at
    // its gate until its process group is recorded (src/core/process/tree.ts `RunProcesses`).
    assert.match(
      ran.command,
      /^export TMPDIR='[^']*\/shell-tmp\/s\d+'\n: fushi-gate [0-9a-f]{16}; kill -STOP \$\$\nls$/,
    );
    const { q: group } = await started(h, "g1", grp("p99?"));
    assert.equal(group.options.env?.BASH_MAX_TIMEOUT_MS, undefined, "group sessions have no Bash");
  });

  it("the guard caps every Bash call's timeout at the limit, background commands included", async () => {
    const h = harness();
    const guard = claudeToolHooks(
      new Guard({
        session: { sessionId: "s1", chatId: DM, profile: "owner", outside: () => false },
        allowed: new Set(["Bash", "Read"]),
        risk: () => ({
          home: "/Users/owner",
          cwd: "/Users/owner/fushi/personas/fushi",
          scratch: "/Users/owner/fushi/personas/fushi/sessions/s1/tmp",
          fushiHome: "/Users/owner/fushi",
          branchPrefix: "fushi/",
          internalHosts: ["corp.example"],
        }),
        approvals: h.approvals,
        audit: h.audit,
        bashTimeoutMs: 60_000,
        waiting: () => {},
        resumed: () => {},
      }),
    );
    const pre = async (tool: string, input: Record<string, unknown>, id: string) => {
      const out = (await guard.preToolUse(
        {
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: input,
          tool_use_id: id,
          session_id: "x",
          transcript_path: "x",
          cwd: "/",
        },
        id,
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput: { permissionDecision: string; updatedInput?: Record<string, unknown> } };
      return out.hookSpecificOutput;
    };
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ command: "ls" }, 60_000],
      [{ command: "sleep 5", timeout: 10_000 }, 10_000],
      [{ command: "pnpm test", timeout: 600_000 }, 60_000],
      [{ command: "make", run_in_background: true }, 60_000],
      [{ command: "x", timeout: "lots" }, 60_000],
      [{ command: "x", timeout: -1 }, 60_000],
    ];
    for (const [i, [input, want]] of cases.entries()) {
      const out = await pre("Bash", input, `b${i}`);
      assert.equal(out.permissionDecision, "allow");
      const effective = out.updatedInput ?? input;
      assert.equal(effective.timeout, want, JSON.stringify(input));
      // The backstop allows the call with the input the model sent or the capped one, and runs the capped one.
      const back = await guard.canUseTool("Bash", input, {
        toolUseID: `b${i}`,
        signal: new AbortController().signal,
      } as never);
      assert.equal(back?.behavior, "allow");
      assert.equal((back as { updatedInput: Record<string, unknown> }).updatedInput.timeout, want);
    }
    // Other tools are left alone.
    const read = await pre("Read", { file_path: "/tmp/x" }, "r1");
    assert.equal(read.updatedInput, undefined);
  });

  it("Claude Code gets the same limit (BASH_DEFAULT_TIMEOUT_MS, BASH_MAX_TIMEOUT_MS); per profile, owner 120 s and coding 600 s", () => {
    assert.deepEqual(PersonaConfig.parse({}).sessions.bashTimeoutSeconds, { owner: 120, coding: 600 });
    assert.deepEqual(
      PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { owner: 30 } } }).sessions.bashTimeoutSeconds,
      { owner: 30, coding: 600 },
    );
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { owner: 4 } } }));
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { coding: 3601 } } }));
    // Group sessions have no Bash; the old single number is gone.
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: { group: 60 } } }));
    assert.throws(() => PersonaConfig.parse({ sessions: { bashTimeoutSeconds: 60 } }));
    const env = sessionEnv({
      profile: "owner",
      outside: false,
      secrets: new Map(),
      never: LARK_NEVER,
      claudeConfigDir: "/x/claude",
      bashTimeoutMs: 90_000,
      baseEnv: { PATH: "/usr/bin", HOME: "/x" },
    });
    assert.deepEqual([env.BASH_DEFAULT_TIMEOUT_MS, env.BASH_MAX_TIMEOUT_MS], ["90000", "90000"]);
  });
});

describe("sessions: the PreToolUse guard (Q1 = A)", () => {
  it("a Bash call with no process to record its command's group is refused, never run ungated", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("hi"));
    await finish(h, q, sid);
    h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit));
    const late = await q.pre("Bash", { command: "ls" }, "tu-late");
    assert.equal(late.permissionDecision, "deny");
    assert.equal(late.permissionDecisionReason, NO_PROCESS);
  });

  it("owner decision 10: a command approved because it outlives the session runs with no gate and without the run's tag; nothing else is exempt", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("start the dev server"));
    const pending = () => h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
    // A sibling before it: gated as usual.
    const before = await q.pre("Bash", { command: "ls" }, "tu0");
    assert.match(
      (before.updatedInput as { command: string }).command,
      /\n: fushi-gate [0-9a-f]{16}; kill -STOP \$\$\nls$/,
    );
    const input = { command: "nohup ./serve.sh > /dev/null 2>&1 &" };
    const decision = q.pre("Bash", input, "tu1");
    await until(() => pending().length === 1);
    const [a] = pending();
    assert.match(a?.reason ?? "", /^outside-run: nohup starts a process that outlives the session$/);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    const d = await decision;
    assert.equal(d.permissionDecision, "allow");
    const run = (d.updatedInput as { command: string }).command;
    // Its $TMPDIR, then the run's tag taken out and the approved line, then exactly the approved command.
    assert.match(
      run,
      /^export TMPDIR='[^']*\/shell-tmp\/s\d+'\nunset FUSHI_RUN; : fushi-approved [0-9a-f]{32}; kill -STOP \$\$\nnohup \.\/serve\.sh > \/dev\/null 2>&1 &$/,
    );
    assert.doesNotMatch(run, /fushi-gate/);
    assert.equal(
      (await q.canUse("Bash", d.updatedInput as Record<string, unknown>, "tu1")).behavior,
      "allow",
    );
    await q.hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: run },
      tool_use_id: "tu1",
      tool_response: "",
    });
    // A nohup isn't known-local, so it marked the session: the next call restarts the process into the
    // tainted owner. There, a sibling is gated, an approved risky call that doesn't outlive the session is
    // gated too, and the same nohup needs its own card again: the tap covered that one call.
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    assert.equal((await q.pre("Bash", { command: "pwd" }, "tu2")).permissionDecision, "deny");
    const q2 = await restarted(h, q, sid);
    const after = await q2.pre("Bash", { command: "pwd" }, "tu3");
    assert.match(
      (after.updatedInput as { command: string }).command,
      /\n: fushi-gate [0-9a-f]{16}; kill -STOP \$\$\npwd$/,
    );
    const rm = q2.pre("Bash", { command: "rm -rf ~/old-build" }, "tu4");
    await until(() => pending().length === 1);
    const [b] = pending();
    assert.doesNotMatch(b?.reason ?? "", /outside-run/);
    h.approvals.decide(b?.approvalId as string, b?.actionHash as string, "approve", "chat", OWNER);
    assert.match(
      ((await rm).updatedInput as { command: string }).command,
      /\n: fushi-gate [0-9a-f]{16}; kill -STOP \$\$\nrm -rf/,
    );
    const again = q2.pre("Bash", input, "tu5");
    await until(() => pending().length === 1);
    const [c] = pending();
    h.approvals.decide(c?.approvalId as string, c?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await again).permissionDecision, "deny");
    assert.ok(getSession(h.db, sid));
  });

  it("a risky call waits for an approval bound to its exact input; on approval that same call continues", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("clean up ~/old-build"));
    const input = { command: "rm -rf ~/old-build" };
    const decision = q.pre("Bash", input, "tu1");
    await until(() => getSession(h.db, sid)?.turn === "waiting_approval");
    const [a] = h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
    assert.equal(a?.kind, "risky_action");
    assert.equal(a?.action.summary, "rm -rf ~/old-build");
    assert.equal(evs(h, "approval.requested").length, 1);
    // A decision quoting another hash is a conflict and changes nothing.
    assert.throws(
      () => h.approvals.decide(a?.approvalId as string, "0".repeat(64), "approve", "console", "console"),
      /actionHash/,
    );
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    const d = await decision;
    assert.equal(d.permissionDecision, "allow");
    // The recorded input, with the Bash time limit the guard capped it at (owner default 120 s), the
    // session's own $TMPDIR set first and the gate line after it.
    const run = d.updatedInput as { command: string; timeout: number };
    assert.equal(run.timeout, 120_000);
    assert.match(
      run.command,
      /^export TMPDIR='[^']*\/shell-tmp\/s\d+'\n: fushi-gate [0-9a-f]{16}; kill -STOP \$\$\nrm -rf ~\/old-build$/,
    );
    assert.equal(getSession(h.db, sid)?.turn, "thinking");
    // The backstop allows exactly that input for that call (as sent, or as it runs), nothing else.
    assert.equal((await q.canUse("Bash", input, "tu1")).behavior, "allow");
    assert.equal((await q.canUse("Bash", run, "tu1")).behavior, "allow");
    assert.equal((await q.canUse("Bash", { command: "rm -rf ~" }, "tu1")).behavior, "deny");
    assert.equal((await q.canUse("Bash", input, "tu-unknown")).behavior, "deny");
    await q.hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: input,
      tool_use_id: "tu1",
      tool_response: "ok",
    });
    const ran = evs(h, "approval.ran");
    assert.deepEqual(
      [
        ran.length,
        (ran[0] as EventMessage).data && (ran[0]?.data as { outcome: string } | undefined)?.outcome,
      ],
      [1, "succeeded"],
    );
  });

  it("no profile pre-allows a tool its canUseTool would see, and the guard still decides every call", async () => {
    const h = harness();
    const { q: owner } = await started(h, "e1", dm("clean up"));
    const { q: group } = await started(h, "g1", grp("hi"));
    for (const o of [owner.options, group.options]) {
      // The SDK's CLAUDE_SDK_CAN_USE_TOOL_SHADOWED condition: a canUseTool with bare allowedTools entries.
      const bare = (o.allowedTools ?? []).filter((t) => t.length > 0 && !t.includes("("));
      assert.ok(!(o.canUseTool && bare.length > 0), "canUseTool would be shadowed");
      assert.notEqual(o.permissionMode, "bypassPermissions");
      const guard = o.hooks?.PreToolUse?.[0];
      assert.equal(guard?.onFailure, "block");
      assert.equal(guard?.matcher, undefined, "every tool");
    }
    // A risky call still waits for the owner, and is blocked when denied.
    const risky = owner.pre("Bash", { command: "rm -rf ~/old-build" }, "r1");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const a = h.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await risky).permissionDecision, "deny");
    assert.equal((await owner.canUse("Bash", { command: "rm -rf ~/old-build" }, "r1")).behavior, "deny");
    // FUSHI's own tools go through the guard too; the backstop allows only the exact call it passed.
    assert.equal((await owner.pre("mcp__fushi__reply", { text: "x" }, "f1")).permissionDecision, "allow");
    assert.equal((await owner.canUse("mcp__fushi__reply", { text: "x" }, "f1")).behavior, "allow");
    assert.equal((await owner.canUse("mcp__fushi__reply", { text: "y" }, "f1")).behavior, "deny");
    assert.equal((await owner.canUse("mcp__fushi__reply", { text: "x" }, "f2")).behavior, "deny");
    // In a group the hook still refuses what the profile lacks.
    assert.equal((await group.pre("Bash", { command: "ls" }, "g1")).permissionDecision, "deny");
  });

  it("deny, expiry and a stop block the call; a floor call is refused with no approval at all", async () => {
    const h = harness();
    const { q, sid } = await started(h, "e1", dm("go"));
    const denied = q.pre("Bash", { command: "rm -rf /tmp/../etc/x" }, "t1");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const a1 = h.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    h.approvals.decide(a1?.approvalId as string, a1?.actionHash as string, "deny", "chat", OWNER);
    const d1 = await denied;
    assert.deepEqual(
      [d1.permissionDecision, d1.permissionDecisionReason],
      ["deny", "The owner denied this."],
    );

    const expired = q.pre("Bash", { command: "rm -rf ~/x" }, "t2");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    await h.clock.advance(APPROVAL_TTL_MS);
    assert.equal((await expired).permissionDecisionReason, "No decision in 24 hours.");

    const before = h.approvals.list({}, undefined, 100).length;
    const floor = await q.pre("Edit", { file_path: h.paths.aclFile, old_string: "a", new_string: "b" }, "t3");
    assert.deepEqual([floor.permissionDecision, floor.permissionDecisionReason], ["deny", FLOOR_REASON]);
    assert.equal(h.approvals.list({}, undefined, 100).length, before, "no approval for a floor call");

    const stopped = q.pre("Bash", { command: "rm -rf ~/y" }, "t4");
    await until(() => h.approvals.list({ status: "pending" }, undefined, 10).length === 1);
    const effects = h.hub.transaction((emit) => h.mgr.stop(sid, "console", emit));
    assert.equal(effects.effects.approvalsCancelled, 1);
    assert.equal((await stopped).permissionDecisionReason, "Stopped.");
    const a4 = h.approvals.list({ status: "resolved" }, undefined, 10)[0]?.item;
    assert.equal(a4?.resolvedReason, "stopped");
  });

  it("a tool outside the profile is refused; a guard that throws blocks the call", async () => {
    const h = harness();
    const { q } = await started(h, "g1", grp("hi"));
    assert.equal((await q.pre("Bash", { command: "ls" }, "t1")).permissionDecision, "deny");
    assert.equal((await q.pre("Read", { file_path: "/etc/hosts" }, "t2")).permissionDecision, "deny");
    assert.equal((await q.pre("mcp__fushi__reply", { text: "x" }, "t3")).permissionDecision, "allow");
    assert.equal(q.options.canUseTool, undefined, "dontAsk: no backstop to ask");
    const { q: owner } = await started(h, "e1", dm("hi"));
    // A non-object input makes classify see nothing odd; a hook input whose classify throws is blocked.
    const bad = await owner.pre(
      "Bash",
      {
        command: {
          toString: () => {
            throw new Error("x");
          },
        },
      },
      "t4",
    );
    assert.equal(bad.permissionDecision, "allow", "non-string command is not a shell command");
    const guard = claudeToolHooks(
      new Guard({
        session: { sessionId: "sx", chatId: DM, profile: "owner", outside: () => false },
        allowed: new Set(["Bash"]),
        risk: () => {
          throw new Error("risk context unavailable");
        },
        approvals: h.approvals,
        audit: h.audit,
        waiting: () => {},
        resumed: () => {},
      }),
    );
    const out = await guard.preToolUse(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
        tool_use_id: "t5",
        session_id: "x",
        transcript_path: "x",
        cwd: "/",
      },
      "t5",
      { signal: new AbortController().signal },
    );
    assert.equal(
      (out as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision,
      "deny",
    );
    assert.ok(auditCount(h.db, "guard.error") > 0);
  });

  it("subagents are held to their own tools", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("look"));
    const sub = { agent_id: "ag1", agent_type: "code-search" };
    assert.equal(
      (await q.pre("Grep", { pattern: "x", path: "/usr/share" }, "s1", sub)).permissionDecision,
      "allow",
    );
    assert.equal((await q.pre("Bash", { command: "ls" }, "s2", sub)).permissionDecision, "deny");
  });

  const guardRows = (h: Harness) =>
    h.db
      .prepare("SELECT kind, reason, refs FROM audit WHERE kind LIKE 'guard.%' ORDER BY audit_id")
      .all()
      .map((r) => ({ kind: r.kind, reason: r.reason, refs: JSON.parse(String(r.refs)) }));

  it("a built-in subagent in an owner session gets the owner's tools (live bug: every call was refused)", async () => {
    // The docs are in a trusted folder, so reading them keeps the session clean (safeguards §4): a read
    // that marked it would deny the calls after it until its process restarts (step 4).
    const h = harness({ persona: { sessions: { trustedFolders: ["~/docs"] } } });
    const docs = join(h.home, "docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "design.md"), "T7");
    const { q } = await started(h, "e1", dm("summarise the docs"));
    // The live shape: three `general-purpose` subagents (the Agent default) reading the persona's docs.
    const sub = { agent_id: "ab7dbd3da183cc84e", agent_type: "general-purpose" };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["Bash", { command: "ls docs" }],
      ["Grep", { pattern: "T7", path: docs }],
      ["Glob", { pattern: "**/*.md", path: docs }],
      ["Read", { file_path: join(docs, "design.md") }],
    ];
    for (const [i, [tool, input]] of calls.entries()) {
      const out = await q.pre(tool, input, `g${i}`, sub);
      assert.equal(out.permissionDecision, "allow", `${tool}: ${out.permissionDecisionReason}`);
      assert.equal((await q.canUse(tool, input, `g${i}`)).behavior, "allow", "the backstop agrees");
    }
    assert.deepEqual(guardRows(h), [], "nothing refused");
    // Starting one: the default type and the owner's own are defined; a type the session lacks is refused.
    assert.equal((await q.pre("Agent", { prompt: "x", description: "d" }, "a1")).permissionDecision, "allow");
    for (const t of ["general-purpose", "Explore", "code-search"])
      assert.equal(
        (await q.pre("Agent", { prompt: "x", subagent_type: t }, `a-${t}`)).permissionDecision,
        "allow",
        t,
      );
    const fork = await q.pre("Agent", { prompt: "x", subagent_type: "fork" }, "a2");
    assert.equal(fork.permissionDecision, "deny");
    assert.deepEqual(guardRows(h).at(-1), {
      kind: "guard.agent",
      reason: "a subagent this session doesn't define",
      refs: { tool: "Agent", subagentType: "fork" },
    });
  });

  it("a subagent's tools are the session's intersected with its declaration; unknown contexts fail closed", async () => {
    const h = harness();
    const { q } = await started(h, "e1", dm("look"));
    const cs = { agent_id: "ag1", agent_type: "code-search" };
    // code-search declares Read, Grep, Glob and the code tools: no Bash, no Write, no WebFetch.
    for (const [tool, input] of [
      ["Bash", { command: "ls" }],
      ["Write", { file_path: "/tmp/x", content: "y" }],
      ["WebFetch", { url: "https://example.com", prompt: "x" }],
    ] as const) {
      const out = await q.pre(tool, input, `c-${tool}`, cs);
      assert.equal(out.permissionDecision, "deny", tool);
    }
    assert.deepEqual(guardRows(h)[0], {
      kind: "guard.profile",
      reason: "tool outside the subagent's tools",
      refs: { tool: "Bash", agentType: "code-search", agentId: "ag1" },
    });
    // Explore is read-only: no Write; Read passes.
    const ex = { agent_id: "ag2", agent_type: "Explore" };
    assert.equal(
      (await q.pre("Write", { file_path: "/tmp/x", content: "y" }, "e1", ex)).permissionDecision,
      "deny",
    );
    assert.equal((await q.pre("Read", { file_path: "/tmp/x" }, "e2", ex)).permissionDecision, "allow");
    // A tool the session itself lacks stays refused for any subagent (the intersection).
    const gp = { agent_id: "ag3", agent_type: "general-purpose" };
    assert.equal(
      (await q.pre("mcp__fushi__ask_owner", { request: "x" }, "p1", gp)).permissionDecision,
      "deny",
    );
    // Unknown contexts: an undefined agent type, a subagent without a type, a main thread naming an agent.
    const before = guardRows(h).length;
    for (const [i, extra] of [
      { agent_id: "ag4", agent_type: "statusline-setup" },
      { agent_id: "ag5" },
      { agent_type: "general-purpose" },
    ].entries()) {
      const out = await q.pre("Read", { file_path: "/tmp/x" }, `u${i}`, extra);
      assert.equal(out.permissionDecision, "deny", JSON.stringify(extra));
      assert.equal((await q.canUse("Read", { file_path: "/tmp/x" }, `u${i}`)).behavior, "deny");
    }
    assert.deepEqual(
      guardRows(h)
        .slice(before)
        .filter((r) => r.kind !== "guard.backstop")
        .map((r) => [r.kind, r.reason, r.refs]),
      [
        [
          "guard.agent",
          "a subagent this session doesn't define",
          { tool: "Read", agentType: "statusline-setup", agentId: "ag4" },
        ],
        ["guard.agent", "a subagent without an agent type", { tool: "Read", agentId: "ag5" }],
        [
          "guard.agent",
          "a main thread running as an agent, which fushid never starts",
          { tool: "Read", agentType: "general-purpose" },
        ],
      ],
    );
  });

  it("a group session has no file or shell tools at all, for its subagents neither, and starts none", async () => {
    const h = harness();
    const { q } = await started(h, "g1", grp("look"));
    for (const extra of [
      {},
      { agent_id: "ag1", agent_type: "general-purpose" },
      { agent_id: "ag2", agent_type: "code-search" },
    ])
      for (const [tool, input] of [
        ["Bash", { command: "ls" }],
        ["Read", { file_path: "/tmp/x" }],
        ["Grep", { pattern: "x" }],
        ["Glob", { pattern: "*" }],
        ["Write", { file_path: "/tmp/x", content: "y" }],
        ["Agent", { prompt: "x" }],
      ] as const)
        assert.equal(
          (await q.pre(tool, input, `${tool}-${JSON.stringify(extra)}`, extra)).permissionDecision,
          "deny",
          `${tool} ${JSON.stringify(extra)}`,
        );
    assert.ok(guardRows(h).every((r) => r.kind === "guard.profile" || r.kind === "guard.agent"));
    assert.equal(
      guardRows(h).filter((r) => r.kind === "guard.agent").length,
      12,
      "a group defines no subagent: every subagent call is an unknown context",
    );
  });
});
