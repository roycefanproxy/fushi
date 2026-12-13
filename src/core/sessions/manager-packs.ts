// Packs, through FUSHI (owner decision 2026-12-03; src/core/packs/install.ts): an owner DM session's
// `pack_request`. `show` lists the installed packs and where each came from, the registered sources with
// what each holds now, and the change that registers a missing one (2026-12-04), with no card. An
// `install` is refused before any card unless it is on the owner's own message in the DM, from a session
// that read no outside content or keeps its capabilities once marked (`sessions.ownerDm.whenMarked: keep`,
// owner decision 2026-12-13) (`packRefusal`); one the plan won't ask for (no registered source, a bundled
// pack, a source that doesn't load, the installed version already) is refused there too. Otherwise the
// guard holds it on a card whose text fushid wrote, with the input fushid pinned (`packPinned`: the
// source's hash and the installed folder's), stored with the approval. Only that approved input runs
// (`packRequest`), once: the new version swapped in, then fushid restarts to run it on trial. `diagnose`
// (2026-12-10) asks fushid to look at one tool again (src/core/packs/health.ts), with no card, from any owner
// session, one that read outside content included: its answer is fushid's own words. A `change` (owner
// decision 2026-12-11; src/core/packs/change.ts) is held to exactly `install`'s rules, which are
// `config_request change`'s: never in a job run, only on the owner's own message in the DM, only from a
// session that read no outside content; its card shows the edit to the source's files and the install's
// changes, and its tap writes the edit into the source folder (fushid, never the session) and installs it.
import { packOpsPaths } from "../packs/change.ts";
import { asPackRequest, packRequestKey } from "../packs/install.ts";
import type { SessionRow } from "../registry/index.ts";
import type { PublishHold } from "./guard.ts";
import { ownerTurn, requestFailed } from "./manager-tools.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";

export const PACK_REQUEST = mcpName("pack_request");

type PackOptions = Pick<SessionManagerOptions, "packRequests" | "audit" | "log">;

/** The key an approved `pack_request` is remembered by: its parsed input, canonical. */
export function packKey(input: Record<string, unknown>): string {
  return packRequestKey(input);
}

/** Why the guard refuses this `pack_request` before any card, or undefined (`show` needs none). */
export function packRefusal(
  o: PackOptions,
  live: Live,
  row: SessionRow,
  input: Record<string, unknown>,
): string | undefined {
  if (live.job) return "job runs don't install or change packs";
  if (!o.packRequests) return "packs can't be read or installed here";
  const r = asPackRequest(input);
  if ("refused" in r) return `not asked: ${r.refused}`;
  // `diagnose` (2026-12-10): fushid's own look at a tool, its words only; an owner session's, no card.
  if (r.action === "show" || r.action === "diagnose") return undefined;
  if (!ownerTurn(live, row).ownerInDm)
    return "only on the owner's own message in this turn, in the DM: ask the owner to say it themselves";
  // Owner decision 2026-12-13: a marked conversation under `sessions.ownerDm.whenMarked: keep` may ask; its
  // card says it read outside content (src/core/approvals/desk.ts).
  if (live.integrity.outside && live.keep === undefined)
    return "this conversation read outside content (messages from others, alerts, logs or web pages): packs are installed or changed only from a clean one. Ask the owner to send `/fushi new`, then ask again";
  return undefined;
}

/**
 * An install's card and pinned input, or why it isn't asked; undefined for `show` (no card). A refusal's
 * detail goes to the owner first (`PackRequests.plan`), so the guard's reason says whether they have it.
 */
export async function packPinned(
  o: PackOptions,
  input: Record<string, unknown>,
): Promise<PublishHold | undefined> {
  const r = asPackRequest(input);
  if ("refused" in r) return { refused: `not asked: ${r.refused}` };
  if (r.action === "show" || r.action === "diagnose") return undefined;
  if (!o.packRequests) return { refused: "packs can't be installed here" };
  const p = await o.packRequests.plan(r);
  if (!p.ok) return { refused: `not asked: ${p.reason}` };
  return { input: { ...p.plan.input }, shown: p.plan.shown, reasons: p.plan.reasons };
}

/**
 * The tool: `show` as asked; an install only once the owner approved its card, exactly as pinned, once.
 * Anything it didn't expect answers in fixed words (`requestFailed`): an error's message can quote the
 * source, and this tool keeps a session clean.
 */
export async function packRequest(
  o: PackOptions,
  live: Live,
  args: Record<string, unknown>,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  try {
    return await request(o, live, args);
  } catch (err) {
    return requestFailed(o, live, "pack.request", err);
  }
}

async function request(
  o: PackOptions,
  live: Live,
  args: Record<string, unknown>,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const requests = o.packRequests;
  if (!requests) return { ok: false, reason: "packs can't be read or installed here" };
  const input = asPackRequest(args);
  if ("refused" in input) return { ok: false, reason: input.refused };
  if (input.action === "show") {
    const r = requests.show();
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  if (input.action === "diagnose") {
    // Also from a conversation that read outside content (owner decision 2026-12-10): FUSHI re-runs only the
    // tool's fixed check or this session's own last failed call, exactly as it ran under the manifest still
    // loaded, once a minute per tool, and answers in its own words only. A re-run gives the session no more
    // than calling the tool again; refusing it only kept the pack fix from the owner.
    const r = await requests.diagnose(
      input.tool ?? "",
      live.turn?.tools.signal ?? AbortSignal.abort(),
      live.sessionId,
    );
    o.audit.write({
      actor: live.sessionId,
      kind: "pack.request",
      decision: r.ok ? "diagnosed" : "not_diagnosed",
      refs: { action: "diagnose", tool: input.tool ?? null },
    });
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  const key = packKey(args);
  const approval = live.approvedRequests?.get(key);
  if (approval === undefined) return { ok: false, reason: "this needs the owner's tap on its card" };
  live.approvedRequests?.delete(key);
  const r = await requests.run(input, { approvalId: approval, sessionId: live.sessionId });
  o.audit.write({
    actor: live.sessionId,
    kind: "pack.request",
    ...(input.action === "change"
      ? {
          // Key paths only, never values, as `config_request`'s row.
          decision: r.changed ? "changed" : "not_changed",
          refs: {
            pack: input.pack ?? null,
            paths: packOpsPaths(input.ops ?? []),
            approvalId: approval,
            changed: r.changed,
          },
        }
      : {
          decision: r.changed ? "installed" : "not_installed",
          refs: { pack: input.pack ?? null, approvalId: approval, changed: r.changed },
        }),
  });
  return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
}
