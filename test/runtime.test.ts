// T20: the agent-runtime port. The conformance suite against the Claude runtime (on the fake SDK) and the
// port-level fake runtime; the profile gate; the Claude hooks' own guarantees; no provider-side tool in any
// profile's options; a session run by the session manager on a runtime that isn't Claude.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { APPROVAL_TTL_MS, Approvals } from "../src/core/approvals/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { getSession, openRegistry } from "../src/core/registry/index.ts";
import { runtimeRefusal } from "../src/core/runtime/gate.ts";
import { PersonaMemory, SessionManager } from "../src/core/sessions/index.ts";
import { PROFILE_IDS, profileDef, type SessionProfile } from "../src/core/sessions/profile-registry.ts";
import { systemPrompt } from "../src/core/sessions/prompt.ts";
import { claudeRuntime, GUARD_TIMEOUT_S } from "../src/runtimes/claude/index.ts";
import type { Options } from "../src/runtimes/claude/sdk.ts";
import { settle } from "./support/clock.ts";
import { FakeRuntime } from "./support/fake-runtime.ts";
import { FakeSdk, until } from "./support/fake-sdk.ts";
import { LARK_ADAPTERS, LARK_SESSIONS } from "./support/modules.ts";
import { CANARY, conformanceSpec, hooksWith, runtimeConformance } from "./support/runtime-conformance.ts";

runtimeConformance({
  name: "claude (fake SDK)",
  make() {
    const sdk = new FakeSdk();
    return {
      runtime: claudeRuntime({ sdk }),
      engine: () => ({
        call: async (name, input, id) => {
          const out = await sdk.last.pre(name, input, id);
          return out.permissionDecision === "allow"
            ? { decision: "allow", input: (out.updatedInput ?? input) as Record<string, unknown> }
            : { decision: "deny", reason: String(out.permissionDecisionReason ?? "") };
        },
      }),
    };
  },
});

runtimeConformance({
  name: "fake runtime",
  make() {
    const runtime = new FakeRuntime();
    return { runtime, engine: () => runtime.last };
  },
});

runtimeConformance({
  name: "fake runtime, deny_and_resend",
  make() {
    const runtime = new FakeRuntime({ approvalMode: "deny_and_resend" });
    return { runtime, engine: () => runtime.last };
  },
});

describe("the Claude runtime's hooks", () => {
  it("register the guard on every tool, failing closed, with a timeout beyond an approval's 24 hours", () => {
    const sdk = new FakeSdk();
    claudeRuntime({ sdk }).start(conformanceSpec(hooksWith(async () => ({ decision: "deny", reason: "x" }))));
    const pre = sdk.last.options.hooks?.PreToolUse;
    assert.equal(pre?.length, 1);
    assert.equal(pre?.[0]?.matcher, undefined, "every tool");
    assert.equal(pre?.[0]?.onFailure, "block");
    assert.equal(pre?.[0]?.timeout, GUARD_TIMEOUT_S);
    assert.ok(GUARD_TIMEOUT_S > APPROVAL_TTL_MS / 1000 && GUARD_TIMEOUT_S > 600);
  });

  it("the backstop denies a call beforeTool never passed when the hooks have none", async () => {
    const sdk = new FakeSdk();
    claudeRuntime({ sdk }).start(conformanceSpec(hooksWith(async () => ({ decision: "deny", reason: "x" }))));
    const r = await sdk.last.canUse("Bash", { command: "ls" }, "t1");
    assert.equal(r.behavior, "deny");
  });

  it("declares hold", () => {
    assert.equal(claudeRuntime({ sdk: new FakeSdk() }).approvalMode, "hold");
  });
});

describe("the profile gate", () => {
  it("a runtime that can't hold a call runs coding sessions only", () => {
    const resend = { id: "resend", approvalMode: "deny_and_resend" as const };
    assert.match(runtimeRefusal(resend, "owner") ?? "", /can't hold a tool call/);
    assert.match(runtimeRefusal(resend, "group") ?? "", /can't run group sessions/);
    assert.equal(runtimeRefusal(resend, "coding"), undefined);
    for (const p of ["owner", "group", "coding"] as const)
      assert.equal(runtimeRefusal({ id: "claude", approvalMode: "hold" }, p), undefined);
  });
});

/**
 * Claude Code's own tools: each one runs in the CLI, so every call reaches the PreToolUse hook (`beforeTool`)
 * and the sandbox. A provider-side tool (hosted web search or code execution, a remote MCP connector) would
 * run at the model provider instead, past the guard, the sandbox and the taint mark (design §4.2, R25).
 */
const LOCAL_TOOLS = new Set([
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

describe("the Claude runtime offers no provider-side tool (design §4.2)", () => {
  /** A session of `profile` started on the fake SDK, clean or marked: the options its `query()` got. */
  function started(profile: SessionProfile, outside: boolean): Options {
    const sdk = new FakeSdk();
    const spec = conformanceSpec(hooksWith(async () => ({ decision: "deny", reason: "x" })));
    const tree = join(spec.home, "tree");
    mkdirSync(join(tree, ".git"), { recursive: true });
    claudeRuntime({ sdk }).start({
      ...spec,
      profile,
      outside,
      systemPrompt: systemPrompt(profile, { voiceSeed: "", styleEntries: [] }),
      ...(profileDef(profile).sandbox.cwd === "tree"
        ? {
            coding: {
              repoId: "mono",
              worktree: tree,
              layout: "clone" as const,
              gitDir: join(tree, ".git"),
              memoryDir: join(spec.paths.personaDir, "repos", "mono", "memory"),
            },
          }
        : {}),
      skillSet: { skills: ["pack-skill"], plugins: [join(spec.home, "snapshot")] },
    });
    return sdk.last.options;
  }

  for (const profile of PROFILE_IDS)
    for (const outside of [false, true])
      it(`${profile}${outside ? ", marked" : ""}: only Claude Code's own tools and fushid's in-process server, nothing configured elsewhere`, () => {
        const o = started(profile, outside);
        assert.deepEqual(Object.keys(o.mcpServers ?? {}), ["fushi"]);
        assert.equal((o.mcpServers?.fushi as { type?: string } | undefined)?.type, "sdk");
        // No MCP server from settings, `.mcp.json`, plugins or agent frontmatter.
        assert.equal(o.strictMcpConfig, true);
        for (const t of o.tools as string[]) {
          assert.ok(LOCAL_TOOLS.has(t), `${t} isn't one of Claude Code's own tools`);
          assert.ok(
            profileDef(profile, { outside }).tools.builtin.includes(t),
            `${t} isn't declared for ${profile}`,
          );
        }
        for (const [name, a] of Object.entries(o.agents ?? {}))
          assert.equal((a as { mcpServers?: unknown }).mcpServers, undefined, `subagent ${name}`);
        for (const p of o.plugins ?? []) assert.equal(p.type, "local");
        assert.equal(o.betas, undefined);
        assert.equal(o.extraArgs, undefined);
      });
});

const AT = "2026-11-15T10:00:00.000Z";
const DM = "lark:oc_dm";
const OWNER = "lark:ou_owner";

function manager(runtime: FakeRuntime) {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-rtm-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const db = openRegistry(paths.registryFile);
  const hub = new EventHub(db, { now: () => new Date(AT) });
  const audit = new AuditLog(db);
  const approvals = new Approvals({ db, hub, audit });
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: paths.memoryDir,
    approvals,
    secrets: () => new Map(),
    knownNames: () => [],
    repos: () => [],
    audit,
    onApprovalOutcome: () => {},
  });
  const mgr = new SessionManager({
    ...LARK_SESSIONS,
    db,
    hub,
    audit,
    approvals,
    memory,
    paths,
    persona: PersonaConfig.parse({}),
    repos: () => [],
    secrets: () => new Map(),
    runtime,
    home,
    baseEnv: { PATH: "/usr/bin:/bin", HOME: home },
    killGroup: () => true,
  });
  return { mgr, db, home, paths };
}

const dm = (text: string) => ({
  dedupId: `d-${text}`,
  chatId: DM,
  chatKind: "dm" as const,
  messageId: `lark:om_${text.length}`,
  sender: OWNER,
  senderIsOwner: true,
  text,
  receivedAt: AT,
});

describe("the session manager on a runtime that isn't Claude", () => {
  it("refuses owner and group sessions on a deny_and_resend runtime", () => {
    const { mgr } = manager(new FakeRuntime({ id: "resend", approvalMode: "deny_and_resend" }));
    for (const profile of ["owner", "group"] as const)
      assert.throws(
        () => mgr.start({ episodeId: `e-${profile}`, chatId: DM, profile, first: [dm("hi")] }),
        /resend runtime can't hold a tool call/,
      );
  });

  it("runs a turn: the input arrives, every tool call goes through the guard, the turn ends on turn_end", async () => {
    const runtime = new FakeRuntime();
    const { mgr, db, home, paths } = manager(runtime);
    const sid = mgr.start({ episodeId: "e1", chatId: DM, profile: "owner", first: [dm("what's up?")] });
    await until(() => runtime.sessions.length === 1 && runtime.last.inputs.length === 1);
    const s = runtime.last;
    assert.equal(s.spec.profile, "owner");
    assert.match(String(s.inputs[0]?.content), /what's up\?/);
    assert.ok(s.spec.tools.names.includes("mcp__fushi__reply"));
    // The canary: a tool outside the profile is refused by the guard, an ordinary read allowed as sent,
    // a write to FUSHI's own secrets refused.
    assert.equal((await s.call(CANARY, {})).decision, "deny");
    assert.deepEqual(await s.call("Read", { file_path: join(home, "notes.txt") }), {
      decision: "allow",
      input: { file_path: join(home, "notes.txt") },
    });
    assert.equal(
      (await s.call("Write", { file_path: join(paths.secretsDir, "x"), content: "y" })).decision,
      "deny",
    );
    s.emit({ kind: "started", ref: "fake-1" }, { kind: "turn_end", outcome: "ok", text: "" });
    await until(() => getSession(db, sid)?.turn !== "thinking");
    await settle();
    assert.equal(getSession(db, sid)?.sdkSessionId, "fake-1");
    assert.equal(mgr.counts().running, 0);
  });
});
