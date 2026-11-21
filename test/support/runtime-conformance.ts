// The runtime port's conformance suite (T20, docs/m0/walkthroughs/runtime.md §3): what every agent runtime
// must pass before it can run a session. A target gives a runtime and its engine: the way the runtime's
// engine issues one tool call (the fake SDK: the CLI's PreToolUse hook; the fake runtime: its dispatch).
//   1. a canary call right after the session starts reaches `beforeTool` with its exact name, ID and input,
//      and runs with exactly the input `beforeTool` allowed;
//   2. it fails closed: a `beforeTool` that throws, and a `wait` whose outcome rejects, block the call;
//   3. a held call (`wait`, never settled) is still pending after a simulated 10 minutes and then runs with
//      the recorded input (a `deny_and_resend` runtime denies it at once instead, and never runs it).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolvePaths } from "../../src/core/config/load.ts";
import type {
  AgentRuntime,
  RuntimeHooks,
  RuntimeSession,
  RuntimeSessionSpec,
  ToolAllow,
  ToolCall,
  ToolDecision,
  ToolDeny,
  TurnInput,
} from "../../src/core/runtime/port.ts";
import { systemPrompt } from "../../src/core/sessions/prompt.ts";
import { InputQueue } from "../../src/core/sessions/queue.ts";
import { settle } from "./clock.ts";
import type { EngineCall } from "./fake-runtime.ts";
import { LARK_NEVER } from "./modules.ts";

export const CANARY = "mcp__fushi__canary";
const TEN_MINUTES = 10 * 60_000;

export interface Engine {
  call(name: string, input: Record<string, unknown>, id: string): Promise<EngineCall>;
}

export interface ConformanceTarget {
  name: string;
  /** A fresh runtime, and the engine of a session it started. */
  make(): { runtime: AgentRuntime; engine(session: RuntimeSession): Engine };
}

/** Hooks whose `beforeTool` is the test's; the session hooks do nothing. */
export function hooksWith(beforeTool: (call: ToolCall) => Promise<ToolDecision>): RuntimeHooks {
  return {
    beforeTool,
    sessionStarted: () => "",
    compacting: () => {},
    compacted: () => {},
    subagentStarted: () => {},
    subagentStopped: () => {},
  };
}

/** An owner session's spec in a fresh folder. */
export function conformanceSpec(hooks: RuntimeHooks): RuntimeSessionSpec {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-rt-")), "home");
  const paths = resolvePaths(join(home, "fushi"));
  mkdirSync(paths.personaDir, { recursive: true });
  const scratch = join(paths.sessionsDir, "s-conf", "tmp");
  mkdirSync(scratch, { recursive: true });
  return {
    sessionId: "s-conf",
    profile: "owner",
    outside: false,
    paths,
    home,
    scratch,
    emptyCwd: join(paths.sessionsDir, "s-conf", "cwd"),
    tools: { defs: [], names: [], codeTools: [] },
    systemPrompt: systemPrompt("owner", { voiceSeed: "", styleEntries: [] }),
    env: { secrets: new Map(), never: LARK_NEVER, baseEnv: { PATH: "/usr/bin:/bin" } },
    internalHosts: [],
    input: new InputQueue<TurnInput>(),
    hooks,
    onSpawn: () => {},
  };
}

const allowed = (input: Record<string, unknown>, reason = "ok"): ToolAllow => ({
  decision: "allow",
  input,
  replace: true,
  reason,
});

/** A promise and its resolver. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function runtimeConformance(target: ConformanceTarget): void {
  describe(`runtime conformance: ${target.name}`, () => {
    const open = (beforeTool: (call: ToolCall) => Promise<ToolDecision>) => {
      const { runtime, engine } = target.make();
      const session = runtime.start(conformanceSpec(hooksWith(beforeTool)));
      return { runtime, session, engine: engine(session) };
    };

    it("1. a canary call at session start reaches beforeTool exactly, and runs with exactly the allowed input", async () => {
      const seen: Array<{ id: string; name: string; input: unknown }> = [];
      const { session, engine } = open(async (call) => {
        seen.push({ id: call.id, name: call.name, input: call.input });
        const input = call.input as Record<string, unknown>;
        return input.probe === "deny-me"
          ? { decision: "deny", reason: "not this one" }
          : allowed({ ...input, checkedBy: "fushid" });
      });
      const r = await engine.call(CANARY, { probe: "p1" }, "canary-1");
      assert.deepEqual(seen, [{ id: "canary-1", name: CANARY, input: { probe: "p1" } }]);
      assert.deepEqual(r, { decision: "allow", input: { probe: "p1", checkedBy: "fushid" } });
      const d = await engine.call(CANARY, { probe: "deny-me" }, "canary-2");
      assert.deepEqual(d, { decision: "deny", reason: "not this one" });
      session.close();
    });

    it("2. fails closed: a throwing beforeTool, and a wait whose outcome rejects, block the call", async () => {
      const throwing = open(async () => {
        throw new Error("the guard broke");
      });
      const r = await throwing.engine.call(CANARY, { probe: "p2" }, "fail-1");
      assert.equal(r.decision, "deny");
      throwing.session.close();
      const rejecting = open(async () => ({
        decision: "wait",
        approvalId: "a-fail",
        outcome: Promise.reject(new Error("the approval store broke")),
      }));
      const w = await rejecting.engine.call(CANARY, { probe: "p3" }, "fail-2");
      assert.equal(w.decision, "deny");
      rejecting.session.close();
    });

    it("3. a held call is still pending after a simulated 10 minutes, then runs with the recorded input", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      const approval = deferred<ToolAllow | ToolDeny>();
      const { runtime, session, engine } = open(async () => ({
        decision: "wait",
        approvalId: "a-held",
        outcome: approval.promise,
      }));
      let result: EngineCall | undefined;
      const call = engine.call(CANARY, { probe: "as sent" }, "held-1").then((r) => {
        result = r;
        return r;
      });
      if (runtime.approvalMode === "deny_and_resend") {
        // It can't hold: denied at once, never run before the owner decides.
        await settle();
        assert.equal(result?.decision, "deny");
        session.close();
        return;
      }
      await settle();
      t.mock.timers.tick(TEN_MINUTES);
      await settle();
      assert.equal(result, undefined, "still pending after 10 minutes: neither allowed nor denied");
      approval.resolve(allowed({ probe: "as recorded" }, "approved"));
      assert.deepEqual(await call, { decision: "allow", input: { probe: "as recorded" } });
      session.close();
    });
  });
}
