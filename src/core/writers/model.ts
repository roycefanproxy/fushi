// Clean writers (owner decision 2026-12-19, clean writers step 2): what fushid's core sees of a writer
// session. A writer is a fresh, throwaway session fushid starts for one job, like the quarantined researcher
// (../research/model.ts): no `sessions` row, no transcript kept, no chat, no memory, skills, settings or
// subagents, no shell, no file tools, no network tools. Its only tools are the ones its profile's job gives it
// (`WriterTool`, fushid's own handlers: read the target's source, run fushid's validators on a draft, submit,
// give up), served as an in-process tool server by the runtime module (src/core/runtime/module.ts
// `writerModel`). Its only inputs are the owner's own typed words for the job, the target's source and the
// format docs (./inputs.ts), so outside content a chat session read never reaches what it writes.
import type { ToolDef } from "../runtime/port.ts";
import type { ModelTier } from "../sessions/profile-registry.ts";

/**
 * The name of the tool server a writer's tools are served under: the writer sees `mcp__writer__<tool>`, and
 * nothing else.
 */
export const WRITER_SERVER = "writer";

/** A writer's tool as the model sees it. */
export const writerToolName = (tool: string): string => `mcp__${WRITER_SERVER}__${tool}`;

/**
 * The runtime's built-in tools, every one denied to a writer by rule as well as left out of its tool list:
 * everything that reads or writes this machine, reaches the network, starts another agent or loads more tools.
 */
export const WRITER_DENIED_BUILTINS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LSP",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "Skill",
  "SlashCommand",
  "ToolSearch",
  "TodoWrite",
  "ExitPlanMode",
  "ListMcpResources",
  "ReadMcpResource",
] as const;

/** A writer's limits: the run's wall clock, the model's turns and spend, and its validator runs. */
export interface WriterLimits {
  /** Wall clock for the whole job; the run is then stopped. */
  timeoutMs: number;
  /** The model's turns. */
  maxTurns: number;
  /** The most one job may spend, in US dollars (the runtime stops the run past it). */
  budgetUsd: number;
  /**
   * fushid's validator runs a job may ask for, its `check` and `submit` calls together: past them it can only
   * give up, so a draft that keeps failing ends instead of looping.
   */
  checks: number;
}

/**
 * The writers, by id: each has one profile (./profiles.ts). The reviewer (clean writers step 5) writes nothing
 * but its findings: the same mechanism, a fresh session with only its job's tools.
 */
export const WRITER_IDS = ["pack_editor", "brief_writer", "reviewer"] as const;
export type WriterId = (typeof WRITER_IDS)[number];

/** A writer's profile: who it is, its fixed instructions, its model tier and its limits. */
export interface WriterProfile {
  readonly id: WriterId;
  /** What the owner and the audit call it: "FUSHI's pack editor", "FUSHI's brief writer", "FUSHI's reviewer". */
  readonly title: string;
  /** Its fixed instructions (no persona, no memory, no repo or owner text). */
  readonly instructions: string;
  readonly tier: ModelTier;
  readonly limits: WriterLimits;
}

/** One run: the profile, the prompt (./inputs.ts `writerPrompt`), the job's tools, and the stop signal. */
export interface WriterRunInput {
  profile: WriterProfile;
  prompt: string;
  /** The job's tools, fushid's own handlers: the writer has no other. */
  tools: readonly ToolDef[];
  /** Aborted when the job is done (a submit accepted, a give-up), the caller stopped, or its time ran out. */
  signal: AbortSignal;
}

export type WriterReply =
  | { ok: true; ms: number; costUsd?: number }
  | { ok: false; reason: "timeout" | "error" | "stopped"; detail?: string; ms: number; costUsd?: number };

/** The writer's model, behind the runtime module: one throwaway run per job. */
export interface WriterModel {
  /** The model's name, for the audit. */
  readonly model: string;
  write(input: WriterRunInput): Promise<WriterReply>;
}
