// The eval suite's Judge on the Claude Agent SDK (T17, docs/m0/walkthroughs/evals.md §2.6.2, Q3): one
// structured call per variant on the strongest model, like the router's model (./route-model.ts) but on a
// plain query (nothing waits on it, so no parked spare): no tools, no MCP servers, no settings files, no
// persistence, the fixed rubric and the verdict's JSON schema; core validates what comes back. The
// result's cost is reported for the run's totals.
import { mkdirSync } from "node:fs";
import { type Options, type Query, type SDKMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import {
  JUDGE_INSTRUCTIONS,
  JUDGE_SCHEMA,
  type JudgeModel,
  type JudgeReply,
} from "../../core/evals/judge.ts";
import { type RouterOptionsInput, routerOptions } from "./route-model.ts";

/** The judge: the strongest model (Q3). */
export const JUDGE_MODEL = "opus";

/** The judge's host options: the router's sealed ones, with its own rubric, schema, model and effort. */
export function judgeOptions(i: RouterOptionsInput): Options {
  return {
    ...routerOptions(i),
    systemPrompt: { type: "custom", prompt: JUDGE_INSTRUCTIONS },
    outputFormat: { type: "json_schema", schema: JUDGE_SCHEMA },
    model: JUDGE_MODEL,
    effort: "high",
    thinking: { type: "adaptive" },
    maxTurns: 2,
  };
}

export interface SdkJudgeModelOptions {
  options: () => Options;
  /** The empty folder the calls run in. */
  cwd: string;
  query?: (params: { prompt: string; options: Options }) => Query;
}

export class SdkJudgeModel implements JudgeModel {
  readonly model = JUDGE_MODEL;
  readonly #o: SdkJudgeModelOptions;

  constructor(o: SdkJudgeModelOptions) {
    this.#o = o;
    mkdirSync(o.cwd, { recursive: true, mode: 0o700 });
  }

  async judge(input: { prompt: string; timeoutMs: number }): Promise<JudgeReply> {
    const started = Date.now();
    const ac = new AbortController();
    const q = (this.#o.query ?? ((p) => sdkQuery(p)))({
      prompt: input.prompt,
      options: { ...this.#o.options(), cwd: this.#o.cwd, abortController: ac },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<JudgeReply>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: "timeout", ms: Date.now() - started }),
        input.timeoutMs,
      );
      timer.unref?.();
    });
    const read = (async (): Promise<JudgeReply> => {
      try {
        for await (const m of q as AsyncIterable<SDKMessage>) {
          if (m.type !== "result") continue;
          const costUsd = typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined;
          if (m.subtype === "success") {
            let output: unknown = m.structured_output;
            if (output === undefined)
              try {
                output = JSON.parse(m.result);
              } catch {}
            return {
              ok: true,
              output,
              ms: Date.now() - started,
              ...(costUsd !== undefined ? { costUsd } : {}),
            };
          }
          return {
            ok: false,
            reason: "error",
            detail: (m.errors ?? []).join("; ") || m.subtype,
            ms: Date.now() - started,
          };
        }
        return { ok: false, reason: "error", detail: "no result", ms: Date.now() - started };
      } catch (err) {
        return { ok: false, reason: "error", detail: (err as Error).message, ms: Date.now() - started };
      }
    })();
    const r = await Promise.race([read, timeout]);
    clearTimeout(timer);
    if (!r.ok) ac.abort();
    try {
      q.close();
    } catch {}
    return r;
  }
}
