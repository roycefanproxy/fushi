// Reading a session's stream (T7, walkthrough §4 "SDK stream → protocol and chat"; the runtime normalises
// it since T20). Replies are tool calls (`mcp__fushi__reply`), so the answer forming (console deltas only:
// no chat card ever shows answer text) comes from the `input_json_delta` chunks of that call:
// `ReplyTextStream` decodes the `text` field of the partial JSON as it grows. `progressStep` records a tool
// call for the progress card's live line, its collapsed steps list and the counts in its summary line, and
// `activityLine` names what is no step (the answer being written); both take the one sanitised label from
// `describeToolCall` (activity.ts), so no argument of a call ever reaches a card.
import type { ProgressStep } from "../adapter/contract.ts";
import type { ProgressTally } from "../adapter/stream.ts";
import { describeToolCall, REPLY_TOOL } from "./activity.ts";

/** Decodes the string value of one key from a JSON object that arrives in pieces. */
export class ReplyTextStream {
  readonly #key: string;
  #buffer = "";
  #emitted = 0;
  #done = false;

  constructor(key = "text") {
    this.#key = key;
  }

  /** The decoded text so far. */
  text = "";

  /** Adds a chunk; returns the text decoded since the last call ("" when none). */
  push(chunk: string): string {
    if (this.#done) return "";
    this.#buffer += chunk;
    const m = new RegExp(`"${this.#key}"\\s*:\\s*"`).exec(this.#buffer);
    if (!m) return "";
    const { text, closed } = decodePartial(this.#buffer.slice(m.index + m[0].length));
    this.#done = closed;
    this.text = text;
    const delta = text.slice(this.#emitted);
    this.#emitted = text.length;
    return delta;
  }
}

/** Decodes a JSON string body up to its closing quote or the last complete character. */
export function decodePartial(body: string): { text: string; closed: boolean } {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') return { text: out, closed: true };
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = body[i + 1];
    if (e === undefined) break;
    if (e === "u") {
      const hex = body.slice(i + 2, i + 6);
      if (hex.length < 4) break;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 5;
      continue;
    }
    out +=
      (
        { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" } as Record<
          string,
          string
        >
      )[e] ?? e;
    i++;
  }
  return { text: out, closed: false };
}

/** Text of a tool result block's content (a string or text blocks), for the transcript. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text"
          ? String((b as { text?: unknown }).text ?? "")
          : "",
      )
      .filter((t) => t !== "")
      .join("\n");
  }
  return "";
}

/** A one-line summary of a tool call's input for the transcript. */
export function inputSummary(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const o = input as Record<string, unknown>;
  for (const k of ["command", "file_path", "pattern", "query", "url", "text", "description"]) {
    if (typeof o[k] === "string") return `${k}: ${(o[k] as string).slice(0, 500)}`;
  }
  return JSON.stringify(o).slice(0, 500);
}

/**
 * A progress-card line for one tool call (`writing the answer…` for the reply tool, else `git log…`), in
 * every chat: the sanitised label from `describeToolCall`, never anything from the call's arguments.
 */
export function activityLine(tool: string, input: unknown): string {
  if (tool === REPLY_TOOL) return "writing the answer…";
  return `${describeToolCall(tool, input)?.label ?? "working on it"}…`;
}

/**
 * One tool call as a step of the progress card's collapsed list, with how it counts in the done line;
 * `undefined` for the reply tool (the answer is the message itself). The same sanitised label as the
 * activity line, in every chat.
 */
export function progressStep(
  tool: string,
  input: unknown,
): { step: ProgressStep; tally?: ProgressTally } | undefined {
  const d = describeToolCall(tool, input);
  if (!d) return undefined;
  const step = { label: d.label };
  return d.tally ? { step, tally: d.tally } : { step };
}
