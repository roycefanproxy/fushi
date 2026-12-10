// The console ports T7 provides (src/core/protocol/handlers.ts): `sessions.*` on the session manager,
// `memory.*` on persona memory and `approvals.*` on the approval store (T10 adds the cards), plus the
// kill switch's stop hooks for sessions, their waiting sends and approvals. Each state change runs in the request's
// transaction with its idempotency key.
import type { OwnerCommands } from "../adapter/intake.ts";
import type { Approvals } from "../approvals/store.ts";
import type { StopHooks } from "../killswitch/index.ts";
import type { ApprovalControl, MemoryControl, SessionControl } from "../protocol/handlers.ts";
import type { Emit, EventHub } from "../protocol/hub.ts";
import type { SessionManager } from "./manager.ts";
import type { PersonaMemory } from "./memory.ts";

export function sessionControl(m: SessionManager): SessionControl {
  return {
    list: (filter, after, limit) => m.list(filter, after, limit),
    show: (sessionId, limit) => m.show(sessionId, limit),
    stop: async (sessionId, ctx) => ctx.commit((emit) => m.stop(sessionId, ctx.actor, emit)),
    // The commit checks the method's result, so it returns `{ session }`.
    start: async (sessionId, ctx) =>
      ctx.commit((emit) => ({ session: m.resumeStopped(sessionId, ctx.actor, emit) })).session,
    kill: async (sessionId, ctx) => ctx.commit((emit) => m.kill(sessionId, ctx.actor, emit)),
  };
}

export function memoryControl(memory: PersonaMemory): MemoryControl {
  return {
    list: async (scope, after, limit) => memory.list(scope, after, limit),
    show: async (scope, factId) => memory.show(scope, factId),
    forget: async (scope, factId, ctx) =>
      ctx.commit(() => ({ scope, factId, ...memory.forget(scope, factId, ctx.actor) })),
  };
}

export function approvalControl(approvals: Approvals): ApprovalControl {
  return {
    list: async (filter, after, limit) => approvals.list(filter, after, limit),
    decide: async (p, ctx) =>
      approvals.decide(
        p.approvalId,
        p.actionHash,
        p.decision,
        "console",
        ctx.actor,
        (fn) => ctx.commit((emit) => ({ approval: fn(emit) })).approval,
      ),
  };
}

/** The kill switch's effects on sessions, their waiting sends and approvals; T13 adds job runs. */
export function sessionStopHooks(
  m: SessionManager,
  jobs?: { interruptRuns(by: string, emit: Emit): number },
  checks?: { interrupt(): void },
): StopHooks {
  return {
    dropSends: (by, emit) => m.dropSends(by, emit),
    cancelApprovals: (by, emit) => m.cancelApprovals(by, emit),
    interruptTurns: (by, emit) => {
      // Tool health's own checks and diagnoses (src/core/packs/health.ts) stop with the turns.
      checks?.interrupt();
      return m.interruptAll(by, emit);
    },
    // T13: runs going are failed (`stopped`) and their held replies dropped.
    interruptJobRuns: (by, emit) => jobs?.interruptRuns(by, emit) ?? 0,
  };
}

/**
 * Card clicks that passed the owner and token checks: a progress card's Stop (purpose `stop`, the session's
 * ID) is the per-session stop, the same as `sessions.stop`; its turn ends interrupted and the card collapses
 * to "✗ Stopped". Other purposes go to `other`.
 */
export function progressStopClicks(
  m: SessionManager,
  hub: Pick<EventHub, "transaction">,
  other: OwnerCommands["cardClick"],
  log?: (message: string) => void,
): OwnerCommands["cardClick"] {
  return (i) => {
    if (i.purpose !== "stop") return other(i);
    try {
      hub.transaction((emit) => m.stop(i.refId, i.by, emit));
    } catch (err) {
      log?.(`progress card stop for ${i.refId} not applied: ${(err as Error).message}`);
    }
  };
}
