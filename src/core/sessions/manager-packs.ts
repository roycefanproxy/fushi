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
// `schema` and `help` (owner decision 2026-12-14) need no card either, from any owner session: the tool
// format in FUSHI's words, and a possible `like` tool's program's own help, run with no network or
// credentials; a `change`'s problems in the session's own values come back to it before any card. Nor does
// `show` with `pack` and `tool` (owner decision 2026-12-14): one tool's definition as loaded, secret values
// hidden (src/core/packs/definition.ts), clean as `show`'s list.
//
// FUSHI's pack editor (owner decision 2026-12-19, clean writers step 2, src/core/packs/editor.ts): a session
// no longer writes a `change`. Its `change` names the pack and may carry a `suggestion`; one that carries
// operations is refused before any card. On the owner's own message in the DM, in any session state (a
// session that read outside content too), the guard has the pack editor write it in a fresh writer session
// from the owner's own typed words in this turn (`ownerTypedWords`), the suggestion labelled untrusted when
// the session is marked; the editor's draft that passes fushid's checks is the card, and the session hears
// only the outcome. An `install` keeps its rules.
import { packOpsPaths } from "../packs/change.ts";
import { asPackRequest, packRequestKey } from "../packs/install.ts";
import type { SessionRow } from "../registry/index.ts";
import type { RanTool } from "../risk/outside.ts";
import { ownerTypedWords } from "../writers/inputs.ts";
import type { PublishHold } from "./guard.ts";
import { ownerTurn, requestFailed } from "./manager-tools.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";

export const PACK_REQUEST = mcpName("pack_request");

type PackOptions = Pick<SessionManagerOptions, "packRequests" | "packEditor" | "audit" | "log">;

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
  // `diagnose` (2026-12-10): fushid's own look at a tool, its words only; an owner session's, no card. `schema`
  // and `help` (2026-12-14): the tool format, and a program's own help run with no network or credentials.
  if (r.action === "show" || r.action === "diagnose" || r.action === "schema" || r.action === "help")
    return undefined;
  if (r.action === "change" && (r.ops !== undefined || r.pinned !== undefined))
    return "a conversation doesn't write a pack change: FUSHI's pack editor does, from the owner's own words. Send `change` with only `pack`, and what you worked out as `suggestion` if you like";
  if (!ownerTurn(live, row).ownerInDm)
    return "only on the owner's own message in this turn, in the DM: ask the owner to say it themselves";
  // Owner decision 2026-12-19: the pack editor writes a change from the owner's own words, whatever this
  // conversation read; its suggestion goes to the editor labelled untrusted when it read outside content.
  if (r.action === "change")
    return o.packEditor
      ? undefined
      : "FUSHI's pack editor isn't available here, so a conversation can't change a pack: the owner edits its source and asks for an install";
  // Owner decision 2026-12-13: a marked conversation under `sessions.ownerDm.whenMarked: keep` may ask; its
  // card says it read outside content (src/core/approvals/desk.ts).
  if (live.integrity.outside && live.keep === undefined)
    return "this conversation read outside content (messages from others, alerts, logs or web pages): packs are installed only from a clean one (a change still goes to FUSHI's pack editor). Ask the owner to send `/fushi new`, then ask again";
  return undefined;
}

/**
 * An install's card and pinned input, or why it isn't asked; undefined for `show` (no card). A refusal's
 * detail goes to the owner first (`PackRequests.plan`), so the guard's reason says whether they have it.
 */
export async function packPinned(
  o: PackOptions,
  live: Live,
  input: Record<string, unknown>,
): Promise<PublishHold | undefined> {
  const r = asPackRequest(input);
  if ("refused" in r) return { refused: `not asked: ${r.refused}` };
  if (r.action === "show" || r.action === "diagnose" || r.action === "schema" || r.action === "help")
    return undefined;
  if (!o.packRequests) return { refused: "packs can't be installed here" };
  if (r.action === "change") {
    // Owner decision 2026-12-19: never the session's own operations (`packRefusal` refused them first).
    if (r.ops !== undefined || r.pinned !== undefined)
      return { refused: "not asked: a conversation doesn't write a pack change: FUSHI's pack editor does" };
    if (!o.packEditor) return { refused: "not asked: FUSHI's pack editor isn't available here" };
    const t = live.turn;
    t?.progress?.headline("FUSHI's pack editor is writing the change");
    let e: Awaited<ReturnType<NonNullable<PackOptions["packEditor"]>["edit"]>>;
    try {
      e = await o.packEditor.edit({
        pack: r.pack ?? "",
        owner: ownerTypedWords(t?.messages ?? []),
        ...(r.suggestion !== undefined
          ? { suggestion: { text: r.suggestion, untrusted: live.integrity.outside } }
          : {}),
        sessionId: live.sessionId,
        ...(t ? { signal: t.tools.signal } : {}),
      });
    } catch (err) {
      // Its error's words may quote the pack: fushid's log only.
      o.log?.(`packs: the pack editor failed: ${(err as Error).message?.slice(0, 300)}`);
      return {
        refused: "not asked: FUSHI's pack editor failed on its own side. Nothing was asked or changed",
      };
    }
    if (!e.ok) return { refused: `not asked: ${e.reason}` };
    return { input: { ...e.plan.input }, shown: e.plan.shown, reasons: e.plan.reasons };
  }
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
): Promise<{ ok: true; text: string; read?: RanTool } | { ok: false; reason: string }> {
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
): Promise<{ ok: true; text: string; read?: RanTool } | { ok: false; reason: string }> {
  const requests = o.packRequests;
  if (!requests) return { ok: false, reason: "packs can't be read or installed here" };
  const input = asPackRequest(args);
  if ("refused" in input) return { ok: false, reason: input.refused };
  if (input.action === "show" && input.tool !== undefined) {
    // Owner decision 2026-12-14: one tool's definition as loaded, every value FUSHI hides written `<hidden>`,
    // FUSHI-mediated pack text like `show`'s (the session stays clean), so a session proposes an exact `change`
    // instead of asking the owner to paste a command. The audit keeps which tool was read, never its text.
    const r = requests.definition(input.pack ?? "", input.tool);
    o.audit.write({
      actor: live.sessionId,
      kind: "pack.request",
      decision: r.ok ? "shown" : "not_shown",
      refs: { action: "show", pack: input.pack ?? null, tool: input.tool },
    });
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  const viewer = {
    sessionId: live.sessionId,
    cleanOwner: live.profile === "owner" && !live.job && !live.integrity.outside,
  };
  if (input.action === "show") {
    const r = requests.show(viewer);
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  if (input.action === "schema") return { ok: true, text: requests.schema().text };
  if (input.action === "help") {
    // Owner decision 2026-12-14: the program of a tool that can be a `like`, with plain subcommand words and
    // `--help`, run as fushid's own probes run (no network, no Keychain, no credential file, no writes but its
    // own temp folder), so a session reads a program's options instead of asking the owner for a command. What
    // ran (`read`) marks the session as that tool's own result would (owner review 2026-12-14): the caller.
    const r = await requests.help(
      input.tool ?? "",
      input.words ?? [],
      live.turn?.tools.signal ?? AbortSignal.abort(),
    );
    o.audit.write({
      actor: live.sessionId,
      kind: "pack.request",
      decision: r.ok ? "helped" : "not_helped",
      refs: { action: "help", tool: input.tool ?? null, words: input.words ?? [] },
    });
    return r.ok
      ? { ok: true, text: r.text, ...(r.read ? { read: r.read } : {}) }
      : { ok: false, reason: r.text };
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
      viewer,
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
