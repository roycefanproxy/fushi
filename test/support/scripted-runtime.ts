// A scripted agent runtime at the port level (T17 replay tests): no SDK, no process, no model. Each turn
// input runs the test's script for that session: every step is a tool call issued the way an engine would
// (`beforeTool` first, then FUSHI's own tool's handler when allowed, then `afterTool`), and the turn ends
// with the running cost the script gives. A built-in that is allowed is "run" as an empty success.
// Safeguards §4 step 4: a step refused because the session's process is restarting at its mark stops the
// turn there, as the killed process would; the session's next process, given fushid's restart note, goes
// on from that step, as a resumed model would.
import type {
  AgentRuntime,
  FailureReport,
  RuntimeEvent,
  RuntimeSession,
  RuntimeSessionSpec,
  ToolOutput,
  TurnInput,
} from "../../src/core/runtime/port.ts";

export type Step =
  | { tool: string; input?: Record<string, unknown> }
  /** The turn ends with this running cost (the runtime's estimate so far); an error ends it failed. */
  | { end: true; costUsd?: number; error?: string };

export interface StepResult {
  tool: string;
  decision: string;
  reason?: string;
  output?: ToolOutput;
}

export interface ScriptContext {
  spec: RuntimeSessionSpec;
  /** 0-based turn number in this session. */
  turn: number;
  input: TurnInput;
  /** What the turn's earlier steps got back. */
  results: StepResult[];
}

export type Script = (ctx: ScriptContext) => Step[];

/** A restart note's first words (src/core/sessions/ruleoftwo.ts `restartedInput`). */
const RESTARTED = "[fushid] This conversation read outside content";
/** A step's refusal while the process restarts (src/core/sessions/ruleoftwo.ts `restartRefusal`). */
const RESTARTING = /FUSHI is restarting it with outside-content limits/;

class ScriptedSession implements RuntimeSession {
  readonly spec: RuntimeSessionSpec;
  readonly results: StepResult[][] = [];
  readonly #queue: RuntimeEvent[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  #calls = 0;

  constructor(spec: RuntimeSessionSpec, script: Script, cut: Map<string, Step[]>) {
    this.spec = spec;
    this.#emit({ kind: "started", ref: `scripted-${spec.sessionId}` });
    void (async () => {
      let turn = 0;
      for await (const input of spec.input) {
        const results: StepResult[] = [];
        this.results.push(results);
        let end: Extract<Step, { end: true }> = { end: true };
        const resumed = typeof input.content === "string" && input.content.startsWith(RESTARTED);
        const steps =
          (resumed ? cut.get(spec.sessionId) : undefined) ?? script({ spec, turn, input, results });
        cut.delete(spec.sessionId);
        for (const [i, step] of steps.entries()) {
          if ("end" in step) {
            end = step;
            break;
          }
          const r = await this.#call(step.tool, step.input ?? {});
          results.push(r);
          if (r.decision === "deny" && RESTARTING.test(r.reason ?? "")) {
            cut.set(spec.sessionId, steps.slice(i));
            return;
          }
        }
        turn++;
        if (this.#ended) return;
        this.#emit(
          end.error
            ? {
                kind: "turn_end",
                outcome: "error",
                text: end.error,
                ...(end.costUsd !== undefined ? { costUsd: end.costUsd } : {}),
              }
            : {
                kind: "turn_end",
                outcome: "ok",
                text: "",
                ...(end.costUsd !== undefined ? { costUsd: end.costUsd } : {}),
              },
        );
      }
    })();
  }

  async #call(name: string, input: Record<string, unknown>): Promise<StepResult> {
    const id = `call-${++this.#calls}`;
    const signal = new AbortController().signal;
    let d = await this.spec.hooks.beforeTool({ id, name, input, signal }).catch((err: unknown) => ({
      decision: "deny" as const,
      reason: `the guard failed: ${(err as Error).message}`,
    }));
    if (d.decision === "wait")
      d = await d.outcome.catch(() => ({ decision: "deny" as const, reason: "rejected" }));
    if (d.decision === "deny") return { tool: name, decision: "deny", reason: d.reason };
    const allowedInput = d.input;
    let output: ToolOutput = { content: [{ type: "text", text: "" }] };
    if (name.startsWith("mcp__fushi__")) {
      const def = this.spec.tools.defs.find((t) => t.name === name.slice("mcp__fushi__".length));
      if (!def) return { tool: name, decision: "missing" };
      output = await def.handler(allowedInput, {});
    }
    await this.spec.hooks.afterTool?.({
      id,
      name,
      input: allowedInput,
      failed: output.isError === true,
      response: output,
    });
    return { tool: name, decision: "allow", output };
  }

  #emit(e: RuntimeEvent): void {
    this.#queue.push(e);
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
    for (;;) {
      const e = this.#queue.shift();
      if (e) {
        yield e;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((r) => {
        this.#wake = r;
      });
      this.#wake = undefined;
    }
  }

  async interrupt(): Promise<undefined> {
    return undefined;
  }

  close(): void {
    this.#ended = true;
    this.#wake?.();
  }

  async stopTask(): Promise<void> {}
}

export class ScriptedRuntime implements AgentRuntime {
  readonly id = "scripted";
  readonly approvalMode = "hold" as const;
  readonly sessions: ScriptedSession[] = [];
  readonly #script: Script;
  /** A turn's steps from the one its restart cut, by session (safeguards §4 step 4). */
  readonly #cut = new Map<string, Step[]>();

  constructor(script: Script) {
    this.#script = script;
  }

  start(spec: RuntimeSessionSpec): RuntimeSession {
    const s = new ScriptedSession(spec, this.#script, this.#cut);
    this.sessions.push(s);
    return s;
  }

  failure(_apiError: string | undefined, text: string): FailureReport {
    return {
      kind: "error",
      ownerLine: `I hit an error and stopped here: ${text.slice(0, 200)}`,
      groupLine: "I hit an error and stopped here.",
      usageLimit: false,
    };
  }
}

/** The text a tool step got back. */
export function outputText(r: StepResult | undefined): string {
  return (r?.output?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
}
