// The sticker library's describing model on the Claude Agent SDK (design: the sticker library; behind the
// runtime port since T20): one plain `query()` per sticker with the router model's host options (no tools,
// no settings, no persistence), its own model, instructions and output schema, and the sticker's image.
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { ModelImageType } from "../../core/adapter/images.ts";
import {
  type DescribeReply,
  STICKER_INSTRUCTIONS,
  STICKER_SCHEMA,
  type StickerModel,
} from "../../core/stickers/describe.ts";
import { type RouterOptionsInput, routerOptions } from "./route-model.ts";

/** The describing model. */
export const STICKER_MODEL = "claude-haiku-5-5";
/** The describing model's host options: the router's, with its own model, instructions and output schema. */
export function stickerModelOptions(i: RouterOptionsInput): Options {
  return {
    ...routerOptions(i),
    model: STICKER_MODEL,
    systemPrompt: { type: "custom", prompt: STICKER_INSTRUCTIONS },
    outputFormat: { type: "json_schema", schema: STICKER_SCHEMA as unknown as Record<string, unknown> },
  };
}

/** The user message: the image, then one line saying what it is. */
export function describeMessage(
  image: { mediaType: ModelImageType; data: string },
  animated: boolean,
): SDKUserMessage {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
        {
          type: "text",
          text: animated ? "Describe this animated sticker (frames in order)." : "Describe this sticker.",
        },
      ],
    },
  };
}

export interface SdkStickerModelOptions {
  /** Host-level options (`stickerModelOptions`), read at each call. */
  options: () => Options;
  /** The empty folder calls run in. */
  cwd: string;
  query?: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
}

/** One plain `query()` per sticker: nobody waits on a parked process for it. */
export class SdkStickerModel implements StickerModel {
  readonly #o: SdkStickerModelOptions;
  constructor(o: SdkStickerModelOptions) {
    this.#o = o;
  }

  async describe(input: {
    image: { mediaType: ModelImageType; data: string };
    animated: boolean;
    timeoutMs: number;
  }): Promise<DescribeReply> {
    const started = Date.now();
    const ac = new AbortController();
    const message = describeMessage(input.image, input.animated);
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield message;
    }
    let q: Query;
    try {
      q = (this.#o.query ?? ((p) => sdkQuery(p)))({
        prompt: prompt(),
        options: { ...this.#o.options(), cwd: this.#o.cwd, abortController: ac },
      });
    } catch (err) {
      return { ok: false, reason: "error", detail: (err as Error).message, ms: Date.now() - started };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<DescribeReply>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: "timeout", ms: Date.now() - started }),
        input.timeoutMs,
      );
      timer.unref?.();
    });
    const read = (async (): Promise<DescribeReply> => {
      try {
        for await (const m of q as AsyncIterable<SDKMessage>) {
          if (m.type !== "result") continue;
          if (m.subtype === "success")
            return { ok: true, output: m.structured_output ?? parse(m.result), ms: Date.now() - started };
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

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
