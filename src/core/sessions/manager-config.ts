// FUSHI's own config, through FUSHI (owner decision 2026-12-03; src/core/config/requests.ts): an owner DM
// session's `config_request`. `show` reads config.yaml or repos.yaml and the places a change may touch, with
// no card. A `change` is refused before any card unless it is on the owner's own message in the DM, from a
// session that read no outside content or keeps its capabilities once marked (`sessions.ownerDm.whenMarked:
// keep`, owner decision 2026-12-13; its card then says so first) (`configRefusal`), so injected content can't spam the owner; a
// change the plan won't ask for (a protected place, a file that wouldn't load, nothing to change) is refused
// there too. Otherwise the guard holds it on a card whose text fushid wrote, with the input fushid pinned
// (`configPinned`: the operations and the file's hashes before and after), stored with the approval as a
// publish card's is. Only that approved input runs (`configRequest`), once: the file written, then fushid
// restarts to load it, on trial.
import { asConfigRequest, configRequestKey, showPath } from "../config/requests.ts";
import type { SessionRow } from "../registry/index.ts";
import type { PublishHold } from "./guard.ts";
import { ownerTurn, requestFailed } from "./manager-tools.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";

export const CONFIG_REQUEST = mcpName("config_request");

type ConfigOptions = Pick<SessionManagerOptions, "configRequests" | "audit" | "log">;

/** The key an approved `config_request` is remembered by: its parsed input, canonical. */
export function configKey(input: Record<string, unknown>): string {
  return configRequestKey(input);
}

/** Why the guard refuses this `config_request` before any card, or undefined (`show` needs none). */
export function configRefusal(
  o: ConfigOptions,
  live: Live,
  row: SessionRow,
  input: Record<string, unknown>,
): string | undefined {
  if (live.job) return "job runs don't change FUSHI's config";
  if (!o.configRequests) return "FUSHI's config can't be read or changed here";
  const r = asConfigRequest(input);
  if ("refused" in r) return `not asked: ${r.refused}`;
  if (r.action === "show") return undefined;
  if (!ownerTurn(live, row).ownerInDm)
    return "only on the owner's own message in this turn, in the DM: ask the owner to say it themselves";
  // Owner decision 2026-12-13: a marked conversation under `sessions.ownerDm.whenMarked: keep` may ask; its
  // card says it read outside content (src/core/approvals/desk.ts).
  if (live.integrity.outside && live.keep === undefined)
    return "this conversation read outside content (messages from others, alerts, logs or web pages): config changes only from a clean one. Ask the owner to send `/fushi new`, then ask again";
  return undefined;
}

/** A change's card and pinned input, or why it isn't asked; undefined for `show` (no card). */
export function configPinned(o: ConfigOptions, input: Record<string, unknown>): PublishHold | undefined {
  const r = asConfigRequest(input);
  if ("refused" in r) return { refused: `not asked: ${r.refused}` };
  if (r.action === "show") return undefined;
  if (!o.configRequests) return { refused: "FUSHI's config can't be changed here" };
  const p = o.configRequests.plan(r);
  if (!p.ok) return { refused: `not asked: ${p.reason}` };
  return { input: { ...p.plan.input }, shown: p.plan.shown, reasons: p.plan.reasons };
}

/**
 * The tool: `show` as asked; a change only once the owner approved its card, then exactly the pinned input,
 * once. fushid restarts shortly after to load it. Anything it didn't expect answers in fixed words
 * (`requestFailed`): an error's message can name a file or quote a pack source, and this tool keeps a
 * session clean.
 */
export async function configRequest(
  o: ConfigOptions,
  live: Live,
  args: Record<string, unknown>,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  try {
    return request(o, live, args);
  } catch (err) {
    return requestFailed(o, live, "config.request", err);
  }
}

function request(
  o: ConfigOptions,
  live: Live,
  args: Record<string, unknown>,
): { ok: true; text: string } | { ok: false; reason: string } {
  const requests = o.configRequests;
  if (!requests) return { ok: false, reason: "FUSHI's config can't be read or changed here" };
  const input = asConfigRequest(args);
  if ("refused" in input) return { ok: false, reason: input.refused };
  if (input.action === "show") {
    const r = requests.show(input.file);
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  const key = configKey(args);
  const approval = live.approvedRequests?.get(key);
  if (approval === undefined) return { ok: false, reason: "this needs the owner's tap on its card" };
  live.approvedRequests?.delete(key);
  const r = requests.run(input, { approvalId: approval, sessionId: live.sessionId });
  o.audit.write({
    actor: live.sessionId,
    kind: "config.request",
    // Key paths only, never values (a refusal's words could quote one).
    decision: r.changed ? "applied" : "not_applied",
    refs: {
      file: input.file,
      paths: (input.ops ?? []).map((op) => `${op.op} ${showPath(input.file, op.path)}`),
      approvalId: approval,
      changed: r.changed,
    },
  });
  return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
}
