// A fake agent runtime at the port level (T20): no SDK and no process. `start()` returns a FakeRuntimeSession
// the test drives: it emits normalised events, reads the turn inputs fushid pushed, and issues tool calls
// through the session's hooks the way an engine would (`call`: `beforeTool`, then a `hold` runtime awaits a
// `wait` while a `deny_and_resend` one denies it at once; a throw or a rejection is a deny).
import type {
  AgentRuntime,
  ApprovalMode,
  FailureReport,
  RuntimeEvent,
  RuntimeSession,
  RuntimeSessionSpec,
  TurnInput,
} from "../../src/core/runtime/port.ts";

/** What the engine did with a call. */
export type EngineCall =
  | { decision: "allow"; input: Record<string, unknown> }
  | { decision: "deny"; reason: string };

export class FakeRuntimeSession implements RuntimeSession {
  readonly spec: RuntimeSessionSpec;
  readonly inputs: TurnInput[] = [];
  readonly #mode: ApprovalMode;
  readonly #queue: RuntimeEvent[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  interrupts = 0;
  closed = false;
  readonly stoppedTasks: string[] = [];
  /** Calls a `deny_and_resend` runtime denied while they waited, with their later outcome. */
  readonly resend: Array<Promise<EngineCall>> = [];
  #calls = 0;

  constructor(spec: RuntimeSessionSpec, mode: ApprovalMode) {
    this.spec = spec;
    this.#mode = mode;
    void (async () => {
      for await (const i of spec.input) this.inputs.push(i);
    })();
  }

  emit(...events: RuntimeEvent[]): void {
    this.#queue.push(...events);
    this.#wake?.();
  }

  end(): void {
    this.#ended = true;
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

  /** The engine issues one tool call: nothing runs before `beforeTool` allows it, with the input it allows. */
  async call(
    name: string,
    input: Record<string, unknown>,
    id = `fc-${++this.#calls}`,
    signal = new AbortController().signal,
  ): Promise<EngineCall> {
    const settle = (d: { decision: "allow" | "deny"; input?: Record<string, unknown>; reason: string }) =>
      d.decision === "allow" && d.input
        ? { decision: "allow" as const, input: d.input }
        : { decision: "deny" as const, reason: d.reason };
    try {
      const d = await this.spec.hooks.beforeTool({ id, name, input, signal });
      if (d.decision !== "wait") return settle(d);
      if (this.#mode === "hold") return settle(await d.outcome);
      this.resend.push(d.outcome.then(settle, () => ({ decision: "deny", reason: "the guard failed" })));
      return { decision: "deny", reason: `waiting for the owner's approval (${d.approvalId})` };
    } catch {
      return { decision: "deny", reason: "the guard failed" };
    }
  }

  async interrupt(): Promise<undefined> {
    this.interrupts++;
    return undefined;
  }

  close(): void {
    this.closed = true;
    this.end();
  }

  async stopTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
  }
}

export class FakeRuntime implements AgentRuntime {
  readonly id: string;
  readonly approvalMode: ApprovalMode;
  readonly sessions: FakeRuntimeSession[] = [];

  constructor(o: { id?: string; approvalMode?: ApprovalMode } = {}) {
    this.id = o.id ?? "fake";
    this.approvalMode = o.approvalMode ?? "hold";
  }

  start(spec: RuntimeSessionSpec): RuntimeSession {
    const s = new FakeRuntimeSession(spec, this.approvalMode);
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

  get last(): FakeRuntimeSession {
    const s = this.sessions.at(-1);
    if (!s) throw new Error("no session yet");
    return s;
  }
}
