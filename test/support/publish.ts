// Publish calls in tests (safeguards §2.3): a coding session whose reads aren't restricted (a repo marked
// `readsHome`) pushes and opens its MR only from the owner's card. `published` drives one as the SDK does: the PreToolUse hook holds it, the
// owner approves (or denies) the card, and the tool runs with the input the guard released.
import assert from "node:assert/strict";
import type { Approval } from "../../protocol/v1.ts";
import type { Approvals } from "../../src/core/approvals/index.ts";
import { settle } from "./clock.ts";
import type { FakeQuery } from "./fake-sdk.ts";

let n = 0;

export interface Published {
  /** The card's approval, or undefined when the guard refused the call without one. */
  approval?: Approval;
  /** The guard's decision. */
  decision: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown };
  /** The tool's result, when the call was allowed. */
  result?: Awaited<ReturnType<FakeQuery["tool"]>>;
}

/** One publish call through its card; `choice` is the owner's tap (approve by default). */
export async function published(
  approvals: Approvals,
  q: FakeQuery,
  tool: string,
  input: Record<string, unknown>,
  choice: "approve" | "deny" = "approve",
): Promise<Published> {
  const before = new Set(approvals.pending().map((a) => a.approvalId));
  let decided: Published["decision"] | undefined;
  const held = q.pre(`mcp__fushi__${tool}`, input, `pub-${++n}`).then((d) => {
    decided = d;
    return d;
  });
  // The hold may run real processes (a push card reads git): poll on the wall clock, settling between.
  let approval: Approval | undefined;
  const end = Date.now() + 20_000;
  while (decided === undefined && approval === undefined && Date.now() < end) {
    approval = approvals.pending().find((a) => !before.has(a.approvalId));
    if (approval === undefined) {
      await settle(2);
      await new Promise((r) => setTimeout(r, 2));
    }
  }
  if (approval === undefined) {
    const decision = await held;
    return { decision };
  }
  approvals.decide(approval.approvalId, approval.actionHash, choice, "chat", "owner");
  const decision = await held;
  if (decision.permissionDecision !== "allow") return { approval, decision };
  const run = (decision.updatedInput ?? input) as Record<string, unknown>;
  return { approval, decision, result: await q.tool(tool, run) };
}

/** `published`, approved, asserting it ran; the tool's result. */
export async function publishedOk(
  approvals: Approvals,
  q: FakeQuery,
  tool: string,
  input: Record<string, unknown>,
): Promise<NonNullable<Published["result"]>> {
  const p = await published(approvals, q, tool, input);
  assert.equal(p.decision.permissionDecision, "allow", p.decision.permissionDecisionReason ?? "no card");
  assert.ok(p.result);
  return p.result;
}
