// The Agent SDK's stream as the runtime port's events (T20): one event per SDK message. Messages from a
// subagent (`parent_tool_use_id` set) and anything the session manager doesn't read are `other`, which
// still counts as a word from the CLI (a held turn's quiet timer).
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent } from "../../core/runtime/port.ts";

const OTHER: RuntimeEvent = { kind: "other" };

export function normalise(m: SDKMessage): RuntimeEvent {
  switch (m.type) {
    case "system":
      return system(m);
    case "stream_event":
      return m.parent_tool_use_id !== null ? OTHER : streamEvent(m.event);
    case "assistant": {
      if (m.parent_tool_use_id !== null) return OTHER;
      // An API error the CLI answered with (`authentication_failed`, `billing_error`, …).
      const apiError = (m as { error?: string }).error;
      const content = m.message.content as Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }>;
      const parts: Extract<RuntimeEvent, { kind: "assistant" }>["parts"] = [];
      for (const block of content) {
        if (block.type === "text" && block.text) parts.push({ kind: "text", text: block.text });
        else if (block.type === "tool_use" && block.id && block.name)
          parts.push({ kind: "tool_call", id: block.id, name: block.name, input: block.input });
      }
      return { kind: "assistant", ...(apiError ? { apiError } : {}), parts };
    }
    case "user": {
      if (m.parent_tool_use_id !== null) return OTHER;
      const content = m.message.content;
      if (!Array.isArray(content)) return OTHER;
      const results: Array<{ toolCallId: string; content: unknown }> = [];
      for (const block of content as Array<{ type: string; tool_use_id?: string; content?: unknown }>) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        results.push({ toolCallId: block.tool_use_id, content: block.content });
      }
      return { kind: "tool_results", results };
    }
    case "result": {
      const cost = (m as { total_cost_usd?: unknown }).total_cost_usd;
      const usage = (m as { usage?: unknown }).usage;
      const uuids = (m as { user_message_uuids?: unknown }).user_message_uuids;
      const extra = {
        ...(typeof cost === "number" ? { costUsd: cost } : {}),
        ...(usage !== undefined ? { usage } : {}),
        // Follow-ups (probe 2): the only frame that lists every message the turn folded in.
        ...(Array.isArray(uuids)
          ? { consumed: uuids.filter((u): u is string => typeof u === "string") }
          : {}),
      };
      if (m.subtype !== "success")
        return {
          kind: "turn_end",
          outcome: "error",
          text: (m.errors ?? []).join("; ") || m.subtype,
          ...extra,
        };
      const result = (m as { result?: unknown }).result;
      // `success` with `is_error`: the turn ended on an API error, and `result` is its text.
      if ((m as { is_error?: boolean }).is_error) {
        const r = result ?? undefined;
        return {
          kind: "turn_end",
          outcome: "api_error",
          ...(r !== undefined ? { text: String(r) } : {}),
          ...extra,
        };
      }
      return { kind: "turn_end", outcome: "ok", text: typeof result === "string" ? result : "", ...extra };
    }
    default:
      return OTHER;
  }
}

function system(m: Extract<SDKMessage, { type: "system" }>): RuntimeEvent {
  switch (m.subtype) {
    case "init":
      return { kind: "started", ref: m.session_id };
    case "compact_boundary":
      return { kind: "compaction", tokensBefore: m.compact_metadata.pre_tokens };
    case "task_started":
      return {
        kind: "task_started",
        taskId: m.task_id,
        description: m.description,
        background: m.is_backgrounded === true,
        ambient: m.ambient === true || m.skip_transcript === true,
        ...(typeof m.tool_use_id === "string" && m.tool_use_id !== "" ? { toolUseId: m.tool_use_id } : {}),
        ...(typeof m.task_type === "string" && m.task_type !== "" ? { taskType: m.task_type } : {}),
      };
    case "task_updated": {
      const p = m.patch;
      if (p.status === "completed" || p.status === "failed" || p.status === "killed")
        return { kind: "task_updated", taskId: m.task_id, ended: true };
      return {
        kind: "task_updated",
        taskId: m.task_id,
        ended: false,
        ...(p.is_backgrounded === true ? { background: true as const } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
      };
    }
    case "task_notification":
      return {
        kind: "task_ended",
        taskId: m.task_id,
        status: m.status,
        ambient: m.ambient === true,
        ...(typeof m.tool_use_id === "string" && m.tool_use_id !== "" ? { toolUseId: m.tool_use_id } : {}),
        ...(typeof m.output_file === "string" && m.output_file !== "" ? { outputFile: m.output_file } : {}),
      };
    case "background_tasks_changed":
      return {
        kind: "background_tasks",
        tasks: m.tasks
          .filter((x) => x.ambient !== true)
          .map((x) => ({ taskId: x.task_id, description: x.description })),
      };
    case "session_state_changed":
      return { kind: "state", state: m.state };
    default:
      return OTHER;
  }
}

function streamEvent(event: unknown): RuntimeEvent {
  const e = event as {
    type: string;
    index?: number;
    content_block?: { type: string; name?: string; id?: string };
    delta?: { type: string; text?: string; partial_json?: string };
  };
  if (e.type === "message_start") return { kind: "message_start" };
  if (e.type === "content_block_start" && e.index !== undefined) {
    const b = e.content_block;
    if (b?.type === "tool_use" && b.name && b.id)
      return { kind: "tool_call_start", index: e.index, id: b.id, name: b.name };
    return OTHER;
  }
  if (e.type !== "content_block_delta" || !e.delta) return OTHER;
  if (e.delta.type === "text_delta" && e.delta.text) return { kind: "text_delta", text: e.delta.text };
  if (e.delta.type === "input_json_delta" && e.delta.partial_json !== undefined && e.index !== undefined)
    return { kind: "tool_input_delta", index: e.index, partial: e.delta.partial_json };
  return OTHER;
}
