// The clean writers in tests (owner decision 2026-12-19): a scripted writer model that calls its job's tools
// as the runtime would (by name, with arguments), records the prompt, the tool list and every answer, and
// stops when the job's signal is aborted (an accepted submit, a give-up, the caller's stop).
import type { ToolDef } from "../../src/core/runtime/port.ts";
import type { WriterModel, WriterReply, WriterRunInput } from "../../src/core/writers/model.ts";

export interface WriterCall {
  tool: string;
  args: Record<string, unknown>;
  text: string;
  isError: boolean;
}

/** What a script does with one job: call its tools through `call`, in any order. */
export type WriterScript = (
  call: (tool: string, args?: Record<string, unknown>) => Promise<WriterCall>,
  i: WriterRunInput,
) => Promise<void>;

export class FakeWriter implements WriterModel {
  readonly model = "fake-writer";
  readonly prompts: string[] = [];
  readonly instructions: string[] = [];
  readonly tools: string[][] = [];
  readonly calls: WriterCall[] = [];
  reply: WriterReply = { ok: true, ms: 1 };
  /** What the script threw (its own assertion), if it did. */
  scriptError: unknown;

  script: WriterScript;

  constructor(script: WriterScript = async () => {}) {
    this.script = script;
  }

  async write(i: WriterRunInput): Promise<WriterReply> {
    this.prompts.push(i.prompt);
    this.instructions.push(i.profile.instructions);
    this.tools.push(i.tools.map((t) => t.name));
    const call = async (tool: string, args: Record<string, unknown> = {}): Promise<WriterCall> => {
      const def: ToolDef | undefined = i.tools.find((t) => t.name === tool);
      if (!def) throw new Error(`the writer has no tool ${tool}`);
      const out = await def.handler(args, {});
      const c = {
        tool,
        args,
        text: out.content.map((x) => (x.type === "text" ? x.text : "")).join(""),
        isError: out.isError === true,
      };
      this.calls.push(c);
      return c;
    };
    try {
      await this.script(call, i);
    } catch (err) {
      this.scriptError = err;
      return { ok: false, reason: "error", detail: (err as Error).message, ms: 1 };
    }
    return this.reply;
  }
}
