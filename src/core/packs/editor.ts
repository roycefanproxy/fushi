// FUSHI's pack editor (owner decision 2026-12-19, clean writers step 2; design: clean writers §1 "Pack
// editor"): a pack change asked for in the owner's DM, in any session state, is written by a fresh writer
// session (../writers), never by the chat session. Outside content a chat session read could otherwise steer
// what it proposes, and a card shows what a change is, never why it was written.
//
// The chat session's `pack_request change` names the pack and, if it worked out what to change, passes a
// `suggestion`. fushid takes the owner's words from the turn's own messages, verbatim (../writers/inputs.ts
// `ownerTypedWords`: never a quote, a forward, FUSHI's own lines or tool output). The editor reads only those
// words, the suggestion (labelled UNTRUSTED when the session had read outside content), the pack's source
// (`PackRequests.editorSource`: its files, with FUSHI's secrets and the pack's hidden settings written
// `<hidden>`) and the tool format. Its tools: `read_pack`; `check`, which runs fushid's validators on a draft
// of typed operations applied to a scratch copy (`PackRequests.tryChange`: the draft's own values, the edit,
// the loader in the live load, the rules for a tool a session writes, the pack's self-check with what it
// printed, the card and its limits; and sample calls built with `buildCall`, never run); `submit`; and
// `give_up`. No network, no credentials, no outflows: nothing it writes leaves fushid but through the card.
//
// A draft that passes is the owner's normal change card, planned by the same planner as before, saying the
// editor wrote it (and, for an untrusted suggestion, "based on FUSHI's suggestion from a session that read
// outside content"). The chat session hears only a short status: its call waits on that card, or is refused
// with fixed words. The editor's own words (a give-up's reason, the last check's problems) go to the owner as
// a notice in their DM, never to the chat session: they may quote the pack's files. One job at a time, at most
// `EDITOR_PER_HOUR` an hour; each is a `pack.editor` audit row with its outcome and counts, never its words.
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AuditEntry } from "../audit/index.ts";
import { MAX_OPS } from "../config/requests.ts";
import type { ToolDef } from "../runtime/port.ts";
import { tilde as tildeOf } from "../util/paths.ts";
import { ownerTypedWords, SUGGESTION_MAX_CHARS } from "../writers/inputs.ts";
import type { WriterModel, WriterProfile } from "../writers/model.ts";
import { WRITER_PROFILES } from "../writers/profiles.ts";
import { runWriter, type WriterOutcome } from "../writers/runner.ts";
import { packOpsPaths, readPackOps } from "./change.ts";
import {
  type BlockedObservation,
  dedupeObservations,
  filterObservations,
  formatObservedAt,
  formatPackObservations,
  isCleanOwnerOrigin,
  originWords,
  type PackObservations,
  type ToolHealth,
} from "./health.ts";
import {
  type EditorFile,
  type EditorMark,
  type PackPlan,
  type PackRequests,
  textMentionsHost,
  textMentionsPath,
} from "./install.ts";
import type { RefusalDetail } from "./refusal-notice.ts";
import { toolFormatText } from "./tool-format.ts";

export { ownerTypedWords };

/** The pack editor's jobs, at most, in any hour (FUSHI's own: each runs on the owner's quota). */
export const EDITOR_PER_HOUR = 10;
/** Sample calls one check may build. */
export const EDITOR_SAMPLES_MAX = 3;
/** A submit's summary, at most. */
export const EDITOR_SUMMARY_MAX = 300;

/** The audit kind of a pack editor job (decision `carded`, `gave_up` or `failed`). */
export const EDITOR_AUDIT_KIND = "pack.editor";

/** What the chat session hears when the editor gave up: never its words, which go to the owner. */
export const EDITOR_GAVE_UP =
  "FUSHI's pack editor didn't write this change: it needs something from the owner, or can't do it this way. FUSHI sent the owner its reason itself, in a notice in their DM (never to this conversation). Ask them to answer it in their own words, then ask again. Don't read or quote that notice yourself";

export interface PackEditorOptions {
  requests: Pick<PackRequests, "editorSource" | "tryChange">;
  /** The writer's model (the runtime module's); undefined: no pack editor here. */
  model: WriterModel | undefined;
  /**
   * FUSHI's own recent blocked-call observations for the pack being edited (owner decision 2026-12-21):
   * validated and bounded again before the editor sees them.
   */
  observations?: (pack: string) => PackObservations;
  /**
   * Full untruncated 7-day blocked-call observations for the pack (used by the card and guard so entries
   * beyond the editor's prompt slice are still caught, F3). Defaults to `observations(pack).blocked`.
   */
  allObservations?: (pack: string) => readonly BlockedObservation[];
  /** Optional ToolHealth handle (alternative to passing `observations` directly). */
  health?: Pick<ToolHealth, "observationsForPack"> & Partial<Pick<ToolHealth, "allObservationsForPack">>;
  /** Home folders used to validate and tilde-shorten observed writable paths (defaults to user home). */
  homes?: { home: string; fushiHome: string };
  /** Owner's shell PATH (optional): refuses observed writable folders on PATH, matching `writeScope` (N2). */
  ownerPath?: () => string | undefined;
  /** The owner's notice (src/core/packs/refusal-notice.ts): the editor's reason, or its last check's problems. */
  tellOwner?: (r: RefusalDetail) => Promise<boolean> | boolean;
  audit?: { write: (e: AuditEntry) => unknown };
  log?: (line: string) => void;
  now?: () => Date;
  /** Jobs at most in any hour (default `EDITOR_PER_HOUR`). */
  perHour?: number;
  /** The writer's profile (tests shorten its limits). */
  profile?: WriterProfile;
}

/** One change the owner asked for, as the chat session's call and its turn give it. */
export interface PackEditRequest {
  pack: string;
  /** The owner's own typed words for it (`ownerTypedWords`), in order. */
  owner: readonly string[];
  /** The chat session's suggestion, its own text; `untrusted` when it had read outside content. */
  suggestion?: { text: string; untrusted: boolean };
  /** The asking session, for the audit. */
  sessionId: string;
  /** The asking turn's stop. */
  signal?: AbortSignal;
}

export type PackEditOutcome = { ok: true; plan: PackPlan } | { ok: false; reason: string };

export class PackEditor {
  readonly #o: PackEditorOptions;
  readonly #now: () => Date;
  #busy = false;
  #runs: number[] = [];

  constructor(o: PackEditorOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /** The profile it runs (tests read its limits). */
  get profile(): WriterProfile {
    return this.#o.profile ?? WRITER_PROFILES.pack_editor;
  }

  /**
   * Writes the change the owner asked for in a fresh writer session: the plan of a draft that passed, whose
   * card the caller shows, or why not, in fixed words for the asking session.
   */
  async edit(r: PackEditRequest): Promise<PackEditOutcome> {
    const model = this.#o.model;
    if (!model)
      return {
        ok: false,
        reason:
          "FUSHI's pack editor isn't available here, so a conversation can't change a pack: the owner edits its source and asks for an install",
      };
    if (r.owner.length === 0)
      return {
        ok: false,
        reason:
          "FUSHI's pack editor writes a change only from the owner's own typed words in this turn, and this turn has none (a quote, a forward or an attachment isn't the owner's typing): ask the owner to say what to change, in their own words",
      };
    if (r.suggestion && r.suggestion.text.length > SUGGESTION_MAX_CHARS)
      return { ok: false, reason: `\`suggestion\` is at most ${SUGGESTION_MAX_CHARS} characters` };
    if (this.#busy)
      return {
        ok: false,
        reason: "FUSHI's pack editor is writing another change now: ask again once that one's card is out",
      };
    const now = this.#now().getTime();
    this.#runs = this.#runs.filter((t) => now - t < 60 * 60_000);
    const cap = this.#o.perHour ?? EDITOR_PER_HOUR;
    if (this.#runs.length >= cap)
      return {
        ok: false,
        reason: `FUSHI's pack editor has written ${cap} changes this hour already: ask again later`,
      };
    this.#busy = true;
    this.#runs.push(now);
    try {
      return await this.#edit(model, r);
    } finally {
      this.#busy = false;
    }
  }

  async #edit(model: WriterModel, r: PackEditRequest): Promise<PackEditOutcome> {
    const src = await this.#o.requests.editorSource(r.pack);
    if (!src.ok) return { ok: false, reason: src.reason };
    const baseHomes = this.#o.homes ?? { home: homedir(), fushiHome: join(homedir(), ".fushi") };
    const ownerPath = this.#o.ownerPath?.();
    const homes = ownerPath !== undefined ? { ...baseHomes, ownerPath } : baseHomes;
    const rawObs = this.#o.observations?.(r.pack) ?? this.#o.health?.observationsForPack(r.pack);
    const rawAllObs =
      this.#o.allObservations?.(r.pack) ??
      this.#o.health?.allObservationsForPack?.(r.pack) ??
      rawObs?.blocked;
    const blocked = rawObs ? filterObservations(rawObs.blocked, this.#now(), homes) : [];
    const allBlocked = rawAllObs ? dedupeObservations(rawAllObs, this.#now(), homes) : [];
    const observations = rawObs
      ? formatPackObservations({ tools: rawObs.tools, blocked }, homes.home)
      : undefined;
    // F3: a suggestion carrying a non-clean observation the owner didn't type counts as untrusted even if the
    // asking session wasn't marked.
    const suggestionHasUntrustedObs =
      r.suggestion !== undefined &&
      !r.suggestion.untrusted &&
      allBlocked.some((o) => {
        if (isCleanOwnerOrigin(o.origin)) return false;
        const text = r.suggestion?.text ?? "";
        if (o.kind === "host")
          return textMentionsHost([text], o.value) && !textMentionsHost(r.owner, o.value);
        const tilde = tildeOf(o.value, homes.home);
        return (
          textMentionsPath([text], tilde, o.value, homes.home) &&
          !textMentionsPath(r.owner, tilde, o.value, homes.home)
        );
      });
    const effectiveSuggestion = r.suggestion
      ? { ...r.suggestion, untrusted: r.suggestion.untrusted || suggestionHasUntrustedObs }
      : undefined;
    const mark: EditorMark = {
      suggested: effectiveSuggestion !== undefined,
      untrusted: effectiveSuggestion?.untrusted === true,
      hidden: src.hidden,
      // The card shows what the editor worked from (independent review 2026-12-19).
      owner: r.owner,
      ...(effectiveSuggestion ? { suggestion: effectiveSuggestion.text } : {}),
      ...(blocked.length > 0 ? { observations: blocked, home: homes.home } : {}),
      ...(allBlocked.length > 0 ? { allObservations: allBlocked, home: homes.home } : {}),
    };
    const profile = this.profile;
    let lastProblem: string | undefined;
    const tryIt = async (
      a: Record<string, unknown>,
    ): Promise<{ ok: true; text: string; plan: PackPlan } | { ok: false; text: string }> => {
      const ops = readPackOps(a.ops);
      if ("refused" in ops) return { ok: false, text: ops.refused };
      const samples = (Array.isArray(a.samples) ? a.samples : [])
        .slice(0, EDITOR_SAMPLES_MAX)
        .flatMap((x: unknown) => {
          const y = x as { tool?: unknown; args?: unknown } | null;
          return typeof y?.tool === "string" && typeof y.args === "object" && y.args !== null
            ? [{ tool: y.tool, args: y.args as Record<string, unknown> }]
            : [];
        });
      const t = await this.#o.requests.tryChange(r.pack, ops, mark, samples);
      if (t.ok) return t;
      lastProblem = t.reason;
      return { ok: false, text: t.reason };
    };
    const opsShape = z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .max(MAX_OPS)
      .describe("The operations, applied in order to a scratch copy of the pack's source.");
    const outcome = await runWriter<PackPlan>(
      model,
      {
        profile,
        inputs: {
          owner: r.owner,
          ...(effectiveSuggestion ? { suggestion: effectiveSuggestion } : {}),
          ...(observations !== undefined ? { observations } : {}),
          target: targetText(r.pack, src.version, src.files, src.likes),
          docs: [{ title: "The tool format", text: toolFormatText({ editor: true }) }],
        },
        reads: [readPackTool(r.pack, src.files)],
        check: {
          description:
            "Check a draft: FUSHI applies `ops` to a scratch copy of the pack's source and runs its validators. It answers with every problem, or with the owner's card as it would read. `samples`: up to 3 calls of the pack's tools to build as FUSHI would run them (never run).",
          shape: {
            ops: opsShape,
            samples: z
              .array(z.object({ tool: z.string().max(64), args: z.record(z.string(), z.unknown()) }))
              .max(EDITOR_SAMPLES_MAX)
              .optional()
              .describe("Calls to build (never run): each a tool's name and its arguments."),
          },
          run: async (a) => {
            const t = await tryIt(a);
            return { ok: t.ok, text: t.text };
          },
        },
        submit: {
          description:
            "Submit a draft that passed `check`: FUSHI checks it again, and a draft that passes goes to the owner's card. `summary`: one line, what it changes.",
          shape: {
            ops: opsShape,
            summary: z.string().min(1).max(EDITOR_SUMMARY_MAX).describe("One line: what the change does."),
          },
          run: async (a) => {
            const t = await tryIt(a);
            return t.ok ? { ok: true, text: t.text, result: t.plan } : t;
          },
        },
      },
      r.signal ? { signal: r.signal } : {},
    );
    this.#audit(r, mark, outcome);
    if (outcome.ok) return { ok: true, plan: outcome.result };
    return this.#failed(r, mark, outcome, lastProblem);
  }

  /** What the asking session hears of a job that wrote nothing; the editor's words go to the owner. */
  async #failed(
    r: PackEditRequest,
    mark: EditorMark,
    o: Extract<WriterOutcome<PackPlan>, { ok: false }>,
    lastProblem: string | undefined,
  ): Promise<PackEditOutcome> {
    const nothing = "Nothing was asked or changed";
    const obsNote = observedNoticeNote(
      mark.observations ?? [],
      mark.home ?? this.#o.homes?.home ?? homedir(),
    );
    switch (o.why) {
      case "stopped":
        return { ok: false, reason: `Stopped. ${nothing}` };
      case "gave_up":
        await this.#tell(r, mark, `The editor's reason:\n${o.detail ?? ""}${obsNote}`);
        return { ok: false, reason: EDITOR_GAVE_UP };
      case "attempts": {
        const told = lastProblem
          ? await this.#tell(
              r,
              mark,
              `The editor's drafts kept failing FUSHI's checks (${o.checks} tries). The last check said:\n${lastProblem}${obsNote}`,
            )
          : false;
        return {
          ok: false,
          reason: `FUSHI's pack editor couldn't write a change that passes FUSHI's checks in ${o.checks} tries. ${nothing}.${told ? " FUSHI sent the owner what the last check said, in a notice in their DM: don't read or quote it yourself" : ""}`,
        };
      }
      case "timeout":
        return {
          ok: false,
          reason: `FUSHI's pack editor ran out of time (${Math.round(this.profile.limits.timeoutMs / 60_000)} minutes). ${nothing}`,
        };
      default:
        return { ok: false, reason: `FUSHI's pack editor stopped without a change. ${nothing}` };
    }
  }

  /** The owner's notice: the editor's own words, fenced, never the asking session's. */
  async #tell(r: PackEditRequest, mark: EditorMark, detail: string): Promise<boolean> {
    try {
      return (
        (await this.#o.tellOwner?.({
          pack: r.pack,
          detail,
          action: "change",
          kind: "editor",
          ...(mark.untrusted ? { untrusted: true } : {}),
        })) === true
      );
    } catch {
      return false;
    }
  }

  #audit(r: PackEditRequest, mark: EditorMark, o: WriterOutcome<PackPlan>): void {
    try {
      this.#o.audit?.write({
        actor: "fushid",
        kind: EDITOR_AUDIT_KIND,
        decision: o.ok ? "carded" : o.why === "gave_up" ? "gave_up" : "failed",
        ...(o.ok ? {} : { reason: o.why }),
        refs: {
          pack: r.pack,
          sessionId: r.sessionId,
          checks: o.checks,
          ms: o.ms,
          ownerMessages: r.owner.length,
          suggested: mark.suggested,
          untrusted: mark.untrusted,
          ...(mark.observations && mark.observations.length > 0
            ? { observations: mark.observations.length }
            : {}),
          ...(o.ok && o.result.input.action === "change" ? { paths: packOpsPaths(o.result.input.ops) } : {}),
          ...(o.costUsd !== undefined ? { costUsd: o.costUsd } : {}),
        },
      });
    } catch (err) {
      this.#o.log?.(`packs: the pack editor's audit row couldn't be written: ${(err as Error).message}`);
    }
  }
}

/**
 * FUSHI's own provenance summary appended to a give-up / failed-checks owner notice when blocked-call
 * observations were present (V4): never relies solely on the editor's own wording to tell the owner where an
 * observed host or folder came from before they decide whether to retype it.
 */
function observedNoticeNote(obs: readonly BlockedObservation[], home: string): string {
  if (obs.length === 0) return "";
  const lines = obs.map((o) => {
    const what = o.kind === "host" ? "host" : "writable folder";
    const val = o.kind === "write" ? tildeOf(o.value, home) : o.value;
    const origin = o.origin ? `a call from ${originWords(o.origin)}` : "an earlier call (origin unknown)";
    const warn = !isCleanOwnerOrigin(o.origin)
      ? " (a conversation that read outside content can aim a call at anything)"
      : "";
    return `- \`${o.tool}\`: blocked ${what} \`${val}\` (seen ${formatObservedAt(o.at)}, from ${origin})${warn}`;
  });
  return `\n\nFUSHI's recent blocked-call observations for this pack:\n${lines.join("\n")}`;
}

/** What the editor is told of its target: the pack, its version, its files and its possible `like` tools. */
function targetText(
  pack: string,
  version: string | undefined,
  files: readonly EditorFile[],
  likes: readonly string[],
): string {
  return [
    `Pack \`${pack}\`${version ? `, version ${version}` : ""}, from its registered source folder. FUSHI bumps the version itself.`,
    `Its files (read one with \`read_pack\`):`,
    ...files.map((f) => `- ${f.path} (${f.bytes} bytes${f.text === undefined ? ", not text" : ""})`),
    likes.length > 0
      ? `Its tools that can be an \`add_tool\`'s \`like\`: ${likes.join(", ")}.`
      : "None of its tools can be an `add_tool`'s `like`: a new tool in it is the owner's own edit.",
  ].join("\n");
}

/** The editor's read tool: the source's files as `editorSource` gave them. */
function readPackTool(pack: string, files: readonly EditorFile[]): ToolDef {
  return {
    name: "read_pack",
    description: `Pack ${pack}'s files as its source holds them now, before your operations: no \`path\`, the list; a \`path\` from it, that file's text. Values FUSHI hides are written <hidden>.`,
    inputSchema: { path: z.string().max(300).optional().describe("A file's path, as the list gives it.") },
    handler: async (args: { path?: string }) => {
      const out = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text }],
        ...(isError ? { isError: true } : {}),
      });
      if (args.path === undefined)
        return out(
          files
            .map((f) => `- ${f.path} (${f.bytes} bytes${f.text === undefined ? ", not text" : ""})`)
            .join("\n"),
        );
      const f = files.find((x) => x.path === args.path);
      if (!f) return out("No such file in the pack: `read_pack` with no `path` lists them.", true);
      if (f.text === undefined) return out("That file isn't text: FUSHI doesn't show it.", true);
      return out(f.text);
    },
  };
}
