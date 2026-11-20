// Which runtime may run which profile (T20): a runtime that can't hold a tool call for the owner's approval
// (`deny_and_resend`) is refused for owner and group sessions; only coding sessions may use one.
import type { SessionProfile } from "../registry/index.ts";
import { profileDef } from "../sessions/profile-registry.ts";
import type { AgentRuntime } from "./port.ts";

/** Why `runtime` may not run a `profile` session, or undefined when it may. */
export function runtimeRefusal(
  runtime: Pick<AgentRuntime, "id" | "approvalMode">,
  profile: SessionProfile,
): string | undefined {
  if (runtime.approvalMode === "hold" || !profileDef(profile).needsHold) return undefined;
  const why = "can't hold a tool call for the owner's approval";
  return `the ${runtime.id} runtime ${why}, so it can't run ${profile} sessions`;
}
