// Skills, through FUSHI (owner decision 2026-12-02; src/core/packs/requests.ts): an owner DM session's
// `skills_list` and `skills_request`. The guard refuses a `skills_request` that isn't on the owner's own
// message in the DM (as `workspace_request`), one from a session that read outside content (unless it keeps
// its capabilities once marked, `sessions.ownerDm.whenMarked: keep`, owner decision 2026-12-13), an unknown
// action, and a second `check` in one turn, before any card (`skillsRefusal`), so injected content can't
// spam the owner. A change the plan won't ask for (an unknown kind or skill, a skill twice, two of one name,
// nothing to change) is refused there too; otherwise the guard holds it on a card whose text fushid wrote,
// with the input fushid pinned (`skillsPinned`: each skill's lock entry and exactly where it resolved),
// stored with the approval as a publish card's is. Only that approved input runs (`skillsRequest`), once.
// `check` needs no tap: it only looks for a source's update, whose card's Pin is the tap.
import { asSkillRequest } from "../packs/requests.ts";
import type { SessionRow } from "../registry/index.ts";
import type { PublishHold } from "./guard.ts";
import { ownerTurn, requestFailed } from "./manager-tools.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";

export const SKILLS_REQUEST = mcpName("skills_request");

/**
 * A `check` line whose source's fetch failed, or whose check failed after it (the fetched commit's tree or
 * diff): its error is git's, which may quote the remote or what the fetched commit holds.
 */
export const CHECK_FAILED = /: the (?:fetch failed|check failed after the fetch) \(/;

type SkillsOptions = Pick<SessionManagerOptions, "skillRequests" | "audit" | "log">;

/** The turns that ran a `check` (one per turn). */
const checkedTurns = new WeakSet<object>();

/** JSON with every object's keys sorted: one request, one key, however its fields were ordered. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** The key an approved `skills_request` is remembered by: its pinned input, canonical (apart from others'). */
export function skillsKey(input: Record<string, unknown>): string {
  const r = asSkillRequest(input);
  return `skills_request ${canonical("refused" in r ? input : r)}`;
}

/** Why the guard refuses this `skills_request` before any card, or undefined. */
export async function skillsRefusal(
  o: SkillsOptions,
  live: Live,
  row: SessionRow,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  if (live.job) return "job runs don't change skills";
  if (!ownerTurn(live, row).ownerInDm)
    return "only on the owner's own message in this turn, in the DM: ask the owner to say it themselves";
  // Owner decision 2026-12-13: a marked conversation under `sessions.ownerDm.whenMarked: keep` may ask; its
  // card says it read outside content (src/core/approvals/desk.ts).
  if (live.integrity.outside && live.keep === undefined)
    return "this conversation read outside content (messages from others, alerts, logs or web pages): skills change only from a clean one. Ask the owner to send `/fushi new`, then ask again";
  if (!o.skillRequests) return "skills can't be changed here";
  const r = asSkillRequest(input);
  if ("refused" in r) return `not asked: ${r.refused}`;
  if (r.action !== "check") return undefined;
  if (live.turn && checkedTurns.has(live.turn)) return "one `check` per turn: its answer is above";
  const p = await o.skillRequests.plan(r);
  return p.ok ? undefined : `not asked: ${p.reason}`;
}

/** A change's card and pinned input, or why it isn't asked; undefined for `check` (no card). */
export async function skillsPinned(
  o: SkillsOptions,
  input: Record<string, unknown>,
): Promise<PublishHold | undefined> {
  const r = asSkillRequest(input);
  if ("refused" in r) return { refused: `not asked: ${r.refused}` };
  if (r.action === "check") return undefined;
  if (!o.skillRequests) return { refused: "skills can't be changed here" };
  const p = await o.skillRequests.plan(r);
  if (!p.ok) return { refused: `not asked: ${p.reason}` };
  if (!p.plan) return { refused: "not asked: nothing to change" };
  return { input: { ...p.plan.input }, shown: p.plan.shown, reasons: p.plan.reasons };
}

/**
 * The tool: `check` as asked (once a turn); a change only once the owner approved its card, then exactly the
 * pinned input, once. An owner-sessions change restarts this session's process after its turn, so its next
 * turn has the new set. Anything it didn't expect answers in fixed words (`requestFailed`): an error's
 * message can be git's, quoting a source's remote, and this tool keeps a session clean.
 */
export async function skillsRequest(
  o: SkillsOptions,
  live: Live,
  args: Record<string, unknown> & { action: string },
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  try {
    return await request(o, live, args);
  } catch (err) {
    return requestFailed(o, live, "skills.request", err);
  }
}

async function request(
  o: SkillsOptions,
  live: Live,
  args: Record<string, unknown> & { action: string },
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const requests = o.skillRequests;
  if (!requests) return { ok: false, reason: "skills can't be changed here" };
  const input = asSkillRequest(args);
  if ("refused" in input) return { ok: false, reason: input.refused };
  if (input.action === "check") {
    if (live.turn) {
      if (checkedTurns.has(live.turn))
        return { ok: false, reason: "one `check` per turn: its answer is above" };
      checkedTurns.add(live.turn);
    }
    const r = await requests.run(input, live.sessionId);
    o.audit.write({
      actor: live.sessionId,
      kind: "skills.request",
      decision: CHECK_FAILED.test(r.text) ? "failed" : "done",
      refs: { action: "check", source: input.source ?? null },
    });
    return { ok: true, text: r.text };
  }
  const key = skillsKey(args);
  const approval = live.approvedRequests?.get(key);
  if (approval === undefined) return { ok: false, reason: "this needs the owner's tap on its card" };
  live.approvedRequests?.delete(key);
  const r = await requests.run(input, `owner (${approval})`);
  o.audit.write({
    actor: live.sessionId,
    kind: "skills.request",
    decision: r.changed ? (r.ok ? "done" : "partial") : r.ok ? "unchanged" : "refused",
    reason: r.text.slice(0, 300),
    refs: {
      action: input.action,
      kind: input.kind ?? null,
      skills: [...(input.skills ?? [])],
      approvalId: approval,
      changed: r.changed,
    },
  });
  if (r.changed && input.kind === "owner") live.closeAfterTurn = true;
  const after =
    r.changed && input.kind === "owner"
      ? "\nThis conversation restarts after this turn with the new set and carries on where it was; other conversations keep theirs until `/fushi new`."
      : "";
  return r.ok ? { ok: true, text: `${r.text}${after}` } : { ok: false, reason: `${r.text}${after}` };
}

/** `skills_list`: what the skills command reads, bounded. */
export async function skillsList(
  o: SkillsOptions,
  args: {
    view?: "status" | "available" | "show" | undefined;
    source?: string | undefined;
    skill?: string | undefined;
  },
): Promise<{ ok: boolean; text: string }> {
  if (!o.skillRequests) return { ok: false, text: "skills aren't available here" };
  return o.skillRequests.list(args);
}
