// `/fushi fix [<tool>]` (owner decision 2026-12-11; config-requests walkthrough §3.5): the owner applies the
// pack fix fushid's own tool diagnosis named (src/core/packs/health.ts), on one card, with no model in the
// loop. The owner's chats have usually read outside content, and such a conversation can't propose a pack
// change (`pack_request change`); the fix needed `/fushi new` first. Yet fushid already knows it: a tool's
// health record holds the block its sandbox reported and the declaration that would allow it, from its own
// signals (the sandbox's lines, the proxy's refusals, exit 71), never from a model or the tool's text.
//
// fushid parses the command itself, only from the verified owner's typed DM message (src/core/commands), as
// `/fushi upgrade` and `/fushi send`: no session takes part, so a conversation's mark doesn't matter and
// nothing an injection wrote can steer it. The command names a tool, nothing else: the operations come from
// the record (`ToolHealth.fixFor`, mapped by `fixOps` as `show`'s line maps them), planned by `pack_request
// change`'s own planner with every check it has (a registered folder source, `checkPackSource`, the loader
// and the install planner, the alias refusal, the version bump), on `change`'s one card. A tool "likely the
// same" as another (a sibling) gets its own card, marked not confirmed; never the other's.
//
// What stays: a hijacked conversation can call a tool so that its sandbox blocks it (a host, a folder), and
// the diagnosis then suggests widening. So the card names exactly what was blocked (the host, the folder, the
// file), when, and on which kind of call, and asks the owner to apply it only if the tool is meant to reach it.
import type { PersonaConfig } from "../config/schema.ts";
import { TOOL_NAME } from "../manifests/schema.ts";
import { packOpsPaths } from "../packs/change.ts";
import type { CallOrigin, FixFinding, FixItem, FixRefusal, Sighting, ToolHealth } from "../packs/health.ts";
import { asPackRequest, type PackPlan, type PackRequestInput, type PackRequests } from "../packs/install.ts";

export interface FixOptions {
  /** fushid's own diagnosis of each tool. */
  health: Pick<ToolHealth, "fixFor" | "fixable">;
  /** `pack_request change`'s planner and tap, in the owner's mode (a refusal's detail in the answer). */
  packs: Pick<PackRequests, "plan" | "run">;
  /** config.yaml's `packSources`, read live. */
  sources: () => PersonaConfig["packSources"];
}

/** What the card shows: `change`'s own card, with what FUSHI saw and the residual risk. */
export interface FixCard {
  title: string;
  summary: string;
  action: string;
  reasons: string[];
  /** The Apply button's word. */
  run: string;
}

export type FixPrepared =
  | {
      ok: true;
      tool: string;
      pack: string;
      /** The pinned `change`, as the tap runs it. */
      input: PackRequestInput;
      card: FixCard;
      /** For the audit: key paths only, never a value. */
      paths: string;
      /** For the audit: the plan as `change`'s guard records it (key paths and versions only). */
      plan: string;
      /** The finding's operations, as the tap checks them against the record again (`stillFixes`). */
      ops: string;
    }
  | { ok: false; line: string; reason: string; tool?: string; pack?: string };

/** "2026-12-11 10:42 UTC". */
export function cardTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Where a call came from, in words. */
function originWords(o: CallOrigin): string {
  const kind =
    o.kind === "owner"
      ? "an owner conversation"
      : o.kind === "group"
        ? "a group conversation"
        : o.kind === "coding"
          ? "a coding session"
          : "a job run";
  return o.outside ? `${kind} that had read outside content` : kind;
}

/** Which run FUSHI saw the block on, in words. */
function runWords(tool: string, s: Sighting): string {
  const from = s.origin ? ` from ${originWords(s.origin)}` : "";
  if (s.via === "call") return `a call of ${tool}${from}`;
  if (s.via === "rerun") return `FUSHI's re-run of a failed call of ${tool}${from}`;
  return s.origin
    ? `FUSHI's run of ${tool}'s check (after a failed call${from})`
    : `FUSHI's run of ${tool}'s check`;
}

/** How sure, in words. */
function certaintyWords(f: FixFinding, item: FixItem): string {
  if (f.certainty === "likely")
    return "likely: seen in one failing run, and a tool can meet a block in passing";
  return item.sure ? "blocked by: the program never started" : "blocked by: seen in two failing runs";
}

/** One fix's evidence: which call, when, what was blocked, how sure. */
function sawLine(tool: string, f: FixFinding, item: FixItem): string {
  const kept = f.certainty === "blocked" ? "kept" : "likely kept";
  if (item.seen)
    return `${cardTime(item.seen.at)}, ${runWords(tool, item.seen)}: its sandbox ${kept} it from ${item.what} (${certaintyWords(f, item)})`;
  return `since ${cardTime(f.since)} (FUSHI's record; the call's details went with a restart): its sandbox ${kept} it from ${item.what} (${certaintyWords(f, item)})`;
}

/** `change`'s card, as `/fushi fix` shows it: what FUSHI saw first, then the edit and the install. */
export function fixCard(f: FixFinding, plan: PackPlan, expires: string): FixCard {
  const tool = f.tool;
  const summary: string[] = [
    `**Asked by** you: \`/fushi fix ${tool}\` in our DM. The change comes from FUSHI's own diagnosis of ${tool}; no conversation took part.`,
  ];
  if (f.sibling) {
    const of = f.sibling.of;
    const seen = f.items[0]?.seen;
    summary.push(
      `**Not confirmed yet:** FUSHI hasn't seen ${tool} blocked. It runs the same program as ${of}, whose sandbox ${seen ? `kept it from the Keychain (${cardTime(seen.at)}, ${runWords(of, seen)})` : "keeps it from the Keychain"}, and doesn't declare the Keychain either. Apply it only if ${tool} is meant to use the Keychain too; or wait until FUSHI sees ${tool} fail.`,
    );
  } else for (const item of f.items) summary.push(`**What FUSHI saw:** ${sawLine(tool, f, item)}.`);
  if (f.others.length > 0)
    summary.push(
      `**Also seen:** its sandbox ${f.certainty === "blocked" ? "keeps" : "likely keeps"} it from ${f.others.join(", ")}, which this fix doesn't allow: it may not be enough.`,
    );
  summary.push(`**Expires** ${cardTime(expires)} (then nothing changes)`);
  // The residual risk: a conversation can aim a call at what it likes, and a block alone then suggests the
  // widening. The owner sees exactly what would be allowed, and when the blocked call ran.
  const risk = f.items.map((item) =>
    item.seen && !f.sibling
      ? `Apply it only if ${tool} is meant to ${item.meant}. FUSHI suggests \`${item.fix}\` because at ${cardTime(item.seen.at)} ${runWords(tool, item.seen)} was kept from ${item.what}, and a conversation that read outside content can aim a call at anything.`
      : `Apply it only if ${tool} is meant to ${item.meant}: \`${item.fix}\` lets it.`,
  );
  return {
    title: plan.shown.title,
    summary: summary.join("\n"),
    action: plan.shown.detail,
    reasons: [...risk, ...plan.reasons],
    run: plan.shown.run,
  };
}

/** A refusal's line, in plain words. */
function refused(f: FixRefusal, tool: string): string {
  return `Nothing to fix for ${tool}: ${f.text}.`;
}

/**
 * `/fushi fix <tool>`: the finding, the registered source, the plan; the card, or why not (no card). A
 * planner refusal is passed on with its detail: the answer goes to the owner alone.
 */
export async function prepareFix(o: FixOptions, tool: string, expires: string): Promise<FixPrepared> {
  if (!TOOL_NAME.test(tool))
    return {
      ok: false,
      reason: "bad-name",
      line: "`/fushi fix <tool>` takes a loaded tool's name (lower_snake_case); `/fushi fix` alone lists the tools FUSHI can fix.",
    };
  const f = o.health.fixFor(tool);
  if (!f.ok)
    return { ok: false, reason: f.why, line: refused(f, tool), tool, ...(f.pack ? { pack: f.pack } : {}) };
  if (o.sources()[f.pack] === undefined)
    return {
      ok: false,
      reason: "no-source",
      tool,
      pack: f.pack,
      line: `Not asked: pack ${f.pack} has no registered source, so FUSHI can't change it. Register the folder that holds it first: config.yaml's \`packSources.${f.pack}\` (\`dir: <the folder holding its pack.yaml>\`), by hand or by asking me in a conversation that read no outside content. Then send \`/fushi fix ${tool}\` again.`,
    };
  // The same request a session's `change` would be, through the same reader: the same rules on its values.
  const input = asPackRequest({ action: "change", pack: f.pack, ops: f.ops });
  if ("refused" in input)
    return {
      ok: false,
      reason: "ops",
      tool,
      pack: f.pack,
      line: `Not asked: FUSHI's fix for ${tool} isn't a change it can make (${input.refused}).`,
    };
  const p = await o.packs.plan(input, { owner: true });
  if (!p.ok)
    return {
      ok: false,
      reason: "plan",
      tool,
      pack: f.pack,
      line: `Not asked: ${p.reason.replace(/\.+$/, "")}. Nothing changed.`,
    };
  return {
    ok: true,
    tool,
    pack: f.pack,
    input: p.plan.input,
    card: fixCard(f, p.plan, expires),
    paths: packOpsPaths(p.plan.input.action === "change" ? p.plan.input.ops : []),
    plan: p.plan.shown.summary,
    ops: JSON.stringify(f.ops),
  };
}

/**
 * At the tap: whether the health record still names this card's fix (owner decision 2026-12-11). A card lasts
 * a day; the tool may work since (the block was met in passing), or its diagnosis may have changed. Then
 * nothing is applied: why, in plain words. Undefined: still out of service with the same operations.
 */
export function stillFixes(
  o: Pick<FixOptions, "health">,
  card: { tool: string; pack: string; ops: string },
): string | undefined {
  const now = o.health.fixFor(card.tool);
  if (now.ok && now.pack === card.pack && JSON.stringify(now.ops) === card.ops) return undefined;
  if (!now.ok && now.why === "working")
    return `Not applied: ${card.tool} works now (a run succeeded since this card), so what it was kept from was met in passing. Nothing changed.`;
  return `Not applied: FUSHI's diagnosis of ${card.tool} changed since this card${now.ok ? "" : ` (${now.text})`}. Nothing changed; send \`/fushi fix ${card.tool}\` again for a card with what FUSHI sees now.`;
}

/** Plain `/fushi fix`: each tool with a fix FUSHI's diagnosis names, one line each. Changes nothing. */
export function fixListText(o: FixOptions): { text: string; count: number } {
  const all = o.health.fixable();
  if (all.length === 0)
    return {
      count: 0,
      text: "No tool's health record names a fix its pack can declare. `fushi doctor` lists every tool's health.",
    };
  const lines = all.map((f) => {
    if (!f.ok) return `- \`${f.tool}\`${f.pack ? ` (pack ${f.pack})` : ""}: ${f.text}.`;
    const fixes = f.items.map((i) => `\`${i.fix}\``).join(", ");
    if (f.sibling)
      return `- \`${f.tool}\` (pack ${f.pack}): not confirmed, it runs the same program as ${f.sibling.of}, which was kept from the Keychain; fix ${fixes}: \`/fushi fix ${f.tool}\``;
    const when = f.items.map((i) => i.seen?.at).find((x) => x !== undefined);
    const what = f.items.map((i) => i.what).join(", ");
    return `- \`${f.tool}\` (pack ${f.pack}): ${f.certainty === "blocked" ? "kept" : "likely kept"} from ${what}${when ? ` (seen ${cardTime(when)})` : ""}; fix ${fixes}: \`/fushi fix ${f.tool}\``;
  });
  return {
    count: all.filter((f) => f.ok).length,
    text: [
      "Tools whose health record names a fix their pack can declare (each command shows one card; nothing changes before your tap):",
      ...lines,
    ].join("\n"),
  };
}
