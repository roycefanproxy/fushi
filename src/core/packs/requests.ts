// FUSHI managing its skills for the owner (owner decision 2026-12-02, skills walkthrough §6c): what an owner
// DM session's `skills_list` reads and what its `skills_request` asks for. Reading goes through the skills
// command's read verbs (`/fushi skills`, `available [<source>]`, `show <skill>`), bounded. A change is
// planned read-only first (SkillManager `preview`: the same checks `/fushi skills enable|disable` makes): a
// request that names an unknown kind or skill, a skill twice (by any of its names), two skills of one name,
// or nothing to change is refused before any card. Otherwise the plan pins the request: each skill's lock
// entry and exactly where it resolved (a source's full pinned commit, a pack's folder, a repo's read
// commit), and the card's text, both stored with the approval. The owner's tap applies exactly those
// entries, once, through the same `enable`/`disable` (a lock.yaml backup, an audit row each), after planning
// them again: if any now resolves elsewhere, nothing is applied. `check` looks for a source's update, whose
// card's Pin is the owner's tap. Skill sources themselves (config.yaml `skills.sources`) stay the owner's to
// change: no action here touches them.
import { parseSkillEntry } from "./lock.ts";
import type { Preview, SkillManager } from "./manage.ts";

/** At most this many skills in one request. */
export const REQUEST_MAX_SKILLS = 8;
/** `skills_list`'s answer, at most. */
export const LIST_MAX_CHARS = 12_000;

export const SKILLS_ACTIONS = ["enable", "disable", "check"] as const;
export type SkillsAction = (typeof SKILLS_ACTIONS)[number];

/** One skill as the plan pinned it: its lock entry and exactly where it resolved. */
export interface PlannedSkill {
  entry: string;
  place: string;
}

export interface SkillRequestInput {
  action: SkillsAction;
  kind?: string;
  skills?: readonly string[];
  source?: string;
  /** fushid's own: what the card showed, pinned when the guard held the call (ignored when a session sends it). */
  planned?: readonly PlannedSkill[];
}

/** What `skills_list` reads. */
export interface SkillListInput {
  view?: "status" | "available" | "show" | undefined;
  source?: string | undefined;
  skill?: string | undefined;
}

/** A change's card text (the desk's publish card: src/core/approvals/store.ts `PublishShown`). */
export interface SkillsShown {
  /** The approval's kind in the console and the approvals list. */
  kind: "skills_request";
  title: string;
  summary: string;
  detail: string;
  /** The Approve button's word. */
  run: string;
}

/** A change, as the card shows it and the tap runs it. */
export interface SkillsPlan {
  /** The input that runs on approval: the canonical entries and their places. */
  input: { action: "enable" | "disable"; kind: string; skills: string[]; planned: PlannedSkill[] };
  shown: SkillsShown;
  /** The card's other lines: what's already so, the backup, what happens to running conversations. */
  reasons: string[];
}

export interface SkillRequestsOptions {
  manager: Pick<SkillManager, "preview" | "enable" | "disable">;
  /** The skills command's read verbs only (none, `available [<source>]`, `show <skill>`), as the model sees them. */
  read: (args: readonly string[]) => Promise<string | string[]>;
  /** Looks for a source's update (every source's without one), as the scheduled check does: one line each. */
  check: (source: string | undefined) => Promise<string>;
  /** The source ids in the persona config's `skills.sources`. */
  configured: () => readonly string[];
}

/** A request as fushid reads it, or why it isn't one: only its own fields, `action` one of the three. */
export function asSkillRequest(input: Record<string, unknown>): SkillRequestInput | { refused: string } {
  const action = input.action;
  if (typeof action !== "string" || !(SKILLS_ACTIONS as readonly string[]).includes(action))
    return { refused: "`action` is enable, disable or check" };
  if (
    input.skills !== undefined &&
    !(Array.isArray(input.skills) && input.skills.every((x) => typeof x === "string"))
  )
    return { refused: "`skills` is a list of skill names" };
  if (input.kind !== undefined && typeof input.kind !== "string") return { refused: "`kind` is a string" };
  if (input.source !== undefined && typeof input.source !== "string")
    return { refused: "`source` is a string" };
  const planned = Array.isArray(input.planned)
    ? input.planned.flatMap((p) =>
        typeof p === "object" &&
        p !== null &&
        typeof (p as PlannedSkill).entry === "string" &&
        typeof (p as PlannedSkill).place === "string"
          ? [{ entry: (p as PlannedSkill).entry, place: (p as PlannedSkill).place }]
          : [],
      )
    : undefined;
  return {
    action: action as SkillsAction,
    ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
    ...(Array.isArray(input.skills) ? { skills: input.skills as string[] } : {}),
    ...(typeof input.source === "string" ? { source: input.source } : {}),
    ...(planned ? { planned } : {}),
  };
}

type Change = Extract<Preview, { noop: false }>;

export class SkillRequests {
  readonly #o: SkillRequestsOptions;

  constructor(o: SkillRequestsOptions) {
    this.#o = o;
  }

  /** `skills_list`: the skills command's answer for the view, bounded. */
  async list(i: SkillListInput): Promise<{ ok: boolean; text: string }> {
    const view = i.view ?? "status";
    let args: string[];
    if (view === "show") {
      if (!i.skill) return { ok: false, text: "`show` needs `skill`: a name as `available` lists it." };
      args = ["show", i.skill];
    } else if (view === "available") args = i.source ? ["available", i.source] : ["available"];
    else args = [];
    const out = await this.#o.read(args);
    const text = typeof out === "string" ? out : out.join("\n");
    if (text.length <= LIST_MAX_CHARS) return { ok: true, text };
    return {
      ok: true,
      text: `${text.slice(0, LIST_MAX_CHARS)}\n… cut at ${LIST_MAX_CHARS} characters of ${text.length}: name a source (\`available\` with \`source\`) or one skill (\`show\`).`,
    };
  }

  /**
   * The guard's look before any card: why this request isn't asked; for `check`, nothing to pin; for a
   * change, the pinned input and the card.
   */
  async plan(i: SkillRequestInput): Promise<{ ok: true; plan?: SkillsPlan } | { ok: false; reason: string }> {
    if (i.action === "check") {
      if (i.kind !== undefined || (i.skills?.length ?? 0) > 0)
        return { ok: false, reason: "`check` takes only `source` (or none, for every source)" };
      const configured = this.#o.configured();
      if (configured.length === 0) return { ok: false, reason: "config.yaml lists no skills sources" };
      if (i.source !== undefined && !configured.includes(i.source))
        return {
          ok: false,
          reason: `no skills source \`${i.source.slice(0, 64)}\`: config.yaml's \`skills.sources\` lists ${configured.join(", ")}`,
        };
      return { ok: true };
    }
    const r = await this.#resolve(i);
    if (!r.ok) return r;
    const { change, same } = r;
    const kind = i.kind as string;
    const state = i.action === "enable" ? "on" : "off";
    if (change.length === 0)
      return {
        ok: false,
        reason: `nothing to change: ${same.map((p) => `\`${p.entry}\``).join(", ")} ${same.length === 1 ? "is" : "are"} already ${state} for ${kind}`,
      };
    return { ok: true, plan: this.#card(i.action, kind, change, same) };
  }

  /**
   * Each named skill resolved to its lock entry and place, checked against the list as the request's earlier
   * skills would change it: a skill named twice (by any of its names) or two skills of one name refuse the
   * whole request.
   */
  async #resolve(
    i: SkillRequestInput,
  ): Promise<
    | { ok: true; change: Change[]; same: Array<Extract<Preview, { noop: true }>> }
    | { ok: false; reason: string }
  > {
    if (i.action === "check") return { ok: false, reason: "`check` changes nothing" };
    if (i.source !== undefined) return { ok: false, reason: "`source` is for `check` only" };
    if (i.kind === undefined) return { ok: false, reason: "name the `kind`: owner, or coding/<repo>" };
    const skills = i.skills ?? [];
    if (skills.length === 0) return { ok: false, reason: "name at least one skill" };
    if (skills.length > REQUEST_MAX_SKILLS)
      return { ok: false, reason: `at most ${REQUEST_MAX_SKILLS} skills in one request` };
    const change: Change[] = [];
    const same: Array<Extract<Preview, { noop: true }>> = [];
    const entries = new Map<string, string>();
    const names = new Map<string, string>();
    for (const raw of skills) {
      const p = await this.#o.manager.preview(i.action, i.kind, raw);
      if (!p.ok) return { ok: false, reason: p.text };
      const earlier = entries.get(p.entry);
      if (earlier !== undefined)
        return {
          ok: false,
          reason: `\`${p.entry}\` is named twice${earlier === raw ? "" : ` (as \`${earlier}\` and \`${raw}\`)`}`,
        };
      entries.set(p.entry, raw);
      if (p.noop) {
        same.push(p);
        continue;
      }
      // Enabling: one name loads once, so two skills of one name in one request can't both go on.
      const name = parseSkillEntry(p.entry).name;
      const clash = i.action === "enable" ? names.get(name) : undefined;
      if (clash !== undefined)
        return {
          ok: false,
          reason: `\`${clash}\` and \`${p.entry}\` are both named ${name}: two skills of one name can't both load`,
        };
      names.set(name, p.entry);
      change.push(p);
    }
    return { ok: true, change, same };
  }

  #card(
    action: "enable" | "disable",
    kind: string,
    change: readonly Change[],
    same: ReadonlyArray<Extract<Preview, { noop: true }>>,
  ): SkillsPlan {
    const who = kind === "owner" ? "owner sessions" : `${kind} sessions`;
    const verb = action === "enable" ? "Enable" : "Disable";
    const names = change.map((p) => `\`${p.entry}\``).join(", ");
    const n = change.length;
    const summary = `lock.yaml: ${action} ${names} for ${who}`;
    return {
      input: {
        action,
        kind,
        skills: change.map((p) => p.entry),
        planned: change.map((p) => ({ entry: p.entry, place: p.place })),
      },
      shown: {
        kind: "skills_request",
        title: `${verb} ${n === 1 ? "a skill" : `${n} skills`} for ${who}?`,
        summary,
        detail: [
          summary,
          ...change.map((p) => `- \`${p.entry}\` · ${p.from}${p.description ? ` · ${p.description}` : ""}`),
        ].join("\n"),
        run: verb,
      },
      reasons: [
        ...(same.length > 0
          ? [
              `Already ${action === "enable" ? "on" : "off"}, unchanged: ${same.map((p) => `\`${p.entry}\``).join(", ")}.`,
            ]
          : []),
        "lock.yaml is backed up beside it first, and each change is audited.",
        kind === "owner"
          ? "This conversation restarts after its turn with the new set (it carries on where it was); other conversations keep theirs until `/fushi new`."
          : `Coding sessions on ${kind.slice("coding/".length)} running now keep theirs; new ones get the new set.`,
      ],
    };
  }

  /**
   * Runs a request: `check` as asked; a change only as the plan pinned it (the tap's caller checks the
   * approval), and only if planning its entries again finds each where the card said.
   */
  async run(i: SkillRequestInput, by: string): Promise<{ ok: boolean; changed: boolean; text: string }> {
    if (i.action === "check") {
      const text = await this.#o.check(i.source);
      return { ok: true, changed: false, text };
    }
    const kind = i.kind as string;
    const planned = i.planned ?? [];
    const skills = i.skills ?? [];
    if (
      planned.length === 0 ||
      planned.length !== skills.length ||
      planned.some((p, k) => p.entry !== skills[k])
    )
      return { ok: false, changed: false, text: "Not applied: this request isn't the one its card showed." };
    const again = await this.#resolve({ action: i.action, kind, skills: planned.map((p) => p.entry) });
    if (!again.ok)
      return {
        ok: false,
        changed: false,
        text: `Not applied: ${again.reason.replace(/\.+$/, "")}. Nothing changed; ask again for a new card.`,
      };
    const now = new Map(again.change.map((p) => [p.entry, p.place]));
    // A disable takes the entry off the list wherever it reads from now: it only has to be on it still.
    const moved = planned.filter((p) =>
      i.action === "disable" ? !now.has(p.entry) : now.get(p.entry) !== p.place,
    );
    if (moved.length > 0)
      return {
        ok: false,
        changed: false,
        text:
          i.action === "disable"
            ? `Not applied: ${moved.map((p) => `\`${p.entry}\``).join(", ")} ${moved.length === 1 ? "is" : "are"} already off for ${kind}. Nothing changed; ask again for a new card.`
            : `Not applied: ${moved.map((p) => `\`${p.entry}\``).join(", ")} no longer ${moved.length === 1 ? "resolves" : "resolve"} where the card said (${moved.map((p) => `${p.entry} → ${now.get(p.entry) ?? "already so"}`).join("; ")}). Nothing changed; ask again for a new card.`,
      };
    const texts: string[] = [];
    let ok = true;
    let changed = false;
    for (const p of planned) {
      const r =
        i.action === "enable"
          ? await this.#o.manager.enable(kind, p.entry, by)
          : await this.#o.manager.disable(kind, p.entry, by);
      ok &&= r.ok;
      changed ||= r.changed;
      texts.push(r.text);
    }
    return { ok, changed, text: texts.join("\n") };
  }
}
