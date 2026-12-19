// FUSHI's brief writer (owner decision 2026-12-19, clean writers step 3, decision 1: mandatory for every
// brief; design: clean writers §1 "Brief writer"). Every coding brief is written by a fresh writer session
// (../writers, the pack editor's mechanism), never by the chat session that asked for it: outside content a
// chat session read could otherwise steer what the coding session is told to do, and a card shows what a
// brief says, never why.
//
// Its inputs, only these (../writers/inputs.ts): the owner's own typed words for the job, taken by fushid
// verbatim (`ownerTypedWords` for a DM turn; the owner's typed reply to a suggestion's card), the chat
// session's suggestion (its `brief` call, labelled UNTRUSTED when it had read outside content), the repo's
// source read-only at the commit FUSHI reads (its default branch in FUSHI's clone), and the repo's agent docs
// (its root CLAUDE.md / AGENTS.md there), plus the brief format. Its tools: `read_repo` and `search_repo`
// (git objects only: no checkout, filter or hook), `check` and `submit` (fushid's brief checks: the fields
// and limits, a repo that allows coding, a base FUSHI's clone has, the scope's globs, and the card as the
// owner would read it), and `give_up`. No network, no credentials, no outflows.
//
// The brief it submits declares its goal, its scope (path globs: src/core/workspace/scope.ts) and its
// acceptance tests; the repo is the one asked for, and the topic is the asking session's own (fushid's, never
// the writer's). The desk then shows it on the brief card, with what it was written from. One job at a time,
// at most `BRIEF_WRITER_PER_HOUR` an hour; each is a `brief.writer` audit row with its outcome and counts,
// never its words. A give-up's reason goes to the owner only.
import { z } from "zod";
import type { AuditEntry } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import type { ToolDef } from "../runtime/port.ts";
import { covering, globProblem, wildcardOnly } from "../workspace/scope.ts";
import { SUGGESTION_MAX_CHARS } from "../writers/inputs.ts";
import type { WriterModel, WriterProfile } from "../writers/model.ts";
import { WRITER_PROFILES } from "../writers/profiles.ts";
import { runWriter, type WriterOutcome } from "../writers/runner.ts";
import { BRIEF_LIMITS, type Brief, type BriefProvenance, parseBrief, renderBrief } from "./brief.ts";
import { APPROVAL_DETAIL_MAX, briefDetail } from "./store.ts";

/** A brief's card text, at most: within the approval's detail, with room to spare. */
export const BRIEF_CARD_MAX = APPROVAL_DETAIL_MAX - 200;

/** The brief writer's jobs, at most, in any hour (each runs on the owner's quota). */
export const BRIEF_WRITER_PER_HOUR = 10;
/** A file `read_repo` shows, at most (bytes); a longer one is cut, and says so. */
export const READ_MAX_BYTES = 100_000;
/** `search_repo`'s lines, at most. */
export const SEARCH_MAX_LINES = 200;
/** The audit kind of a brief writer job (decision `written`, `gave_up` or `failed`). */
export const BRIEF_WRITER_AUDIT_KIND = "brief.writer";

/** The first line of a brief's card when the writer was given an untrusted suggestion (the pack editor's ⚠). */
export const BRIEF_UNTRUSTED_LINE =
  "⚠ Based on FUSHI's suggestion from a session that read outside content. FUSHI's brief writer, a fresh session, wrote this brief from your own words and took the suggestion as data only, but the suggestion may have been steered: check every line, its scope above all.";

/** The card's line saying who wrote a brief, and from what. */
export function briefWriterLine(p: Pick<BriefProvenance, "suggestion" | "untrusted">): string {
  return p.suggestion !== undefined
    ? `Written by FUSHI's brief writer, a fresh session that read only your own words, ${p.untrusted ? "that suggestion" : "FUSHI's suggestion"}, the repo and its agent docs.`
    : "Written by FUSHI's brief writer, a fresh session that read only your own words, the repo and its agent docs.";
}

/** The repo as the brief writer reads it: git objects at one commit of FUSHI's clone, never a checkout. */
export interface RepoReader {
  /** The commit it reads at (the default branch's tip in FUSHI's clone). */
  commit: string;
  /** A folder's entries (`""`: the root), or undefined when there is no such folder. */
  list(
    dir: string,
  ): Promise<Array<{ name: string; kind: "dir" | "file" | "link" | "submodule" }> | undefined>;
  /** A file: its text (cut past `READ_MAX_BYTES`), or that it isn't there or isn't text. */
  read(
    path: string,
  ): Promise<{ text: string; cut: boolean } | { missing: true } | { binary: true; bytes: number }>;
  /** `path:line:text` lines holding `text` (a fixed string), under `dir` when given; at most SEARCH_MAX_LINES. */
  search(text: string, dir?: string): Promise<{ lines: string[]; more: boolean }>;
  /** Every file's path at the commit (the scope's coverage note). */
  paths(): Promise<string[]>;
  /** The repo's agent docs at the commit: its root CLAUDE.md and AGENTS.md, as one text ("" when none). */
  docs(): Promise<string>;
  /** Whether a commit (7 to 40 hex digits) is in FUSHI's clone, on the default branch (its tip's ancestor). */
  onDefault(rev: string): Promise<boolean>;
}

export interface BriefWriterOptions {
  /** The writer's model (the runtime module's); undefined: no brief writer, so no brief. */
  model: WriterModel | undefined;
  /** The repo's reader, or why it can't be read (no clone yet). */
  reader: (repo: ResolvedRepo) => Promise<RepoReader | { refused: string }>;
  /** The topic exists (a brief's `topic`). */
  topicExists?: (id: string) => boolean;
  audit?: { write: (e: AuditEntry) => unknown };
  log?: (line: string) => void;
  now?: () => Date;
  perHour?: number;
  /** The writer's profile (tests shorten its limits). */
  profile?: WriterProfile;
}

/** One brief the owner asked for. */
export interface BriefWriteRequest {
  repo: ResolvedRepo;
  /** The owner's own typed words for it, in order. */
  owner: readonly string[];
  /** The chat session's suggestion, as text; `untrusted` when it had read outside content. */
  suggestion?: { text: string; untrusted: boolean };
  /** The asking session's own topic (fushid's; the writer never sets it). */
  topicId?: string;
  /** The asking session, for the audit. */
  sessionId: string;
  signal?: AbortSignal;
}

export type BriefWriteOutcome =
  | { ok: true; brief: Brief; provenance: BriefProvenance; summary: string }
  | {
      ok: false;
      /** Fixed words for whoever asked (the chat session, or the owner's DM line). */
      reason: string;
      /** The writer's own words (a give-up's reason, the last check's problems): the owner's only. */
      detail?: string;
    };

/** What the writer submits: a brief, without the repo and topic (fushid's). */
const DraftShape = z
  .object({
    goal: z.enum(["fix", "reproduce"]),
    task: z.string().max(BRIEF_LIMITS.scope),
    scope: z.array(z.string().max(300)).max(BRIEF_LIMITS.paths),
    acceptanceTests: z.string().max(BRIEF_LIMITS.acceptanceTests),
    base: z.string().max(BRIEF_LIMITS.base).optional(),
    evidence: z.array(z.string().max(BRIEF_LIMITS.evidenceItem)).max(BRIEF_LIMITS.evidence).optional(),
    suspectedLocation: z.string().max(BRIEF_LIMITS.suspectedLocation).optional(),
  })
  .describe(
    "The brief: goal, task, scope (path globs), acceptanceTests; optionally base, evidence, suspectedLocation.",
  );

/** A scope covering this share of the repo's files, or more, is the whole repo in all but name. */
const NEARLY_ALL = 0.9;

export class BriefWriter {
  readonly #o: BriefWriterOptions;
  readonly #now: () => Date;
  #busy = false;
  #runs: number[] = [];

  constructor(o: BriefWriterOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  get profile(): WriterProfile {
    return this.#o.profile ?? WRITER_PROFILES.brief_writer;
  }

  /** Writes the brief the owner asked for in a fresh writer session, or says why not. */
  async write(r: BriefWriteRequest): Promise<BriefWriteOutcome> {
    const model = this.#o.model;
    if (!model)
      return {
        ok: false,
        reason:
          "FUSHI's brief writer isn't available here, and every brief is written by it: no brief was made",
      };
    if (r.owner.length === 0)
      return {
        ok: false,
        reason:
          "FUSHI's brief writer writes a brief only from the owner's own typed words, and there are none (a quote, a forward or an attachment isn't the owner's typing)",
      };
    if (r.suggestion && r.suggestion.text.length > SUGGESTION_MAX_CHARS)
      return { ok: false, reason: `the suggestion is at most ${SUGGESTION_MAX_CHARS} characters` };
    if (this.#busy)
      return {
        ok: false,
        reason: "FUSHI's brief writer is writing another brief now: ask again once its card is out",
      };
    const now = this.#now().getTime();
    this.#runs = this.#runs.filter((t) => now - t < 60 * 60_000);
    const cap = this.#o.perHour ?? BRIEF_WRITER_PER_HOUR;
    if (this.#runs.length >= cap)
      return {
        ok: false,
        reason: `FUSHI's brief writer has written ${cap} briefs this hour already: ask again later`,
      };
    this.#busy = true;
    this.#runs.push(now);
    try {
      return await this.#write(model, r);
    } finally {
      this.#busy = false;
    }
  }

  async #write(model: WriterModel, r: BriefWriteRequest): Promise<BriefWriteOutcome> {
    const reader = await this.#o.reader(r.repo);
    if ("refused" in reader)
      return { ok: false, reason: `FUSHI's brief writer can't read ${r.repo.id}: ${reader.refused}` };
    const docs = await reader.docs().catch(() => "");
    const provenance: BriefProvenance = {
      owner: [...r.owner],
      ...(r.suggestion ? { suggestion: r.suggestion.text } : {}),
      untrusted: r.suggestion?.untrusted === true,
    };
    let lastProblem: string | undefined;
    const tryIt = async (
      a: Record<string, unknown>,
    ): Promise<{ ok: true; text: string; brief: Brief } | { ok: false; text: string }> => {
      const d = DraftShape.safeParse(a.brief);
      if (!d.success) {
        const i = d.error.issues[0];
        return { ok: false, text: `brief.${i?.path.join(".") ?? ""}: ${i?.message ?? "invalid"}` };
      }
      const t = await this.#check(r, reader, d.data, provenance);
      if (!t.ok) lastProblem = t.text;
      return t;
    };
    const outcome = await runWriter<{ brief: Brief; summary: string }>(
      model,
      {
        profile: this.profile,
        inputs: {
          owner: r.owner,
          ...(r.suggestion ? { suggestion: r.suggestion } : {}),
          target: [
            `Repo \`${r.repo.id}\`${r.repo.purpose ? ` (${r.repo.purpose})` : ""}: its default branch is \`${r.repo.defaultBranch}\`. You read it at commit ${reader.commit} of FUSHI's clone, with \`read_repo\` and \`search_repo\`.`,
            "The brief is for this repo only: if the owner's words are about another, give up and say so.",
          ].join("\n"),
          docs: [{ title: "The brief format", text: BRIEF_FORMAT }],
          // The repo's own words: data, never FUSHI's (independent review).
          ...(docs.trim() !== ""
            ? {
                data: [
                  {
                    title: `${r.repo.id}'s agent docs (CLAUDE.md, AGENTS.md)`,
                    text: docs.slice(0, 64 * 1024),
                  },
                ],
              }
            : {}),
        },
        reads: readTools(reader),
        check: {
          description:
            "Check a brief: FUSHI runs its brief checks and answers with every problem, or with the brief's card as the owner will read it.",
          shape: { brief: DraftShape },
          run: async (a) => {
            const t = await tryIt(a);
            return { ok: t.ok, text: t.text };
          },
        },
        submit: {
          description:
            "Submit a brief that passed `check`: FUSHI checks it again, and one that passes goes to the owner's card. `summary`: one line.",
          shape: {
            brief: DraftShape,
            summary: z.string().min(1).max(300).describe("One line: what the brief asks for."),
          },
          run: async (a) => {
            const t = await tryIt(a);
            return t.ok
              ? { ok: true, text: t.text, result: { brief: t.brief, summary: String(a.summary ?? "") } }
              : t;
          },
        },
      },
      r.signal ? { signal: r.signal } : {},
    );
    this.#audit(r, provenance, outcome);
    if (outcome.ok)
      return { ok: true, brief: outcome.result.brief, provenance, summary: outcome.result.summary };
    const nothing = "No brief was made";
    switch (outcome.why) {
      case "stopped":
        return { ok: false, reason: `Stopped. ${nothing}` };
      case "gave_up":
        return {
          ok: false,
          reason: `FUSHI's brief writer didn't write this brief: it needs something from the owner, or can't do it this way. ${nothing}`,
          detail: `The brief writer's reason:\n${outcome.detail ?? ""}`,
        };
      case "attempts":
        return {
          ok: false,
          reason: `FUSHI's brief writer couldn't write a brief that passes FUSHI's checks in ${outcome.checks} tries. ${nothing}`,
          ...(lastProblem ? { detail: `The last check said:\n${lastProblem}` } : {}),
        };
      case "timeout":
        return {
          ok: false,
          reason: `FUSHI's brief writer ran out of time (${Math.round(this.profile.limits.timeoutMs / 60_000)} minutes). ${nothing}`,
        };
      default:
        return { ok: false, reason: `FUSHI's brief writer stopped without a brief. ${nothing}` };
    }
  }

  /** fushid's checks on a draft: the brief's own, the base, the scope; passed, the card's text. */
  async #check(
    r: BriefWriteRequest,
    reader: RepoReader,
    d: z.infer<typeof DraftShape>,
    provenance: BriefProvenance,
  ): Promise<{ ok: true; text: string; brief: Brief } | { ok: false; text: string }> {
    const problems: string[] = [];
    const scope = d.scope.map((g) => g.trim());
    for (const g of scope) {
      const why = globProblem(g);
      if (why) problems.push(`scope ${JSON.stringify(g)}: ${why}`);
      else if (wildcardOnly(g))
        problems.push(
          `scope ${JSON.stringify(g)}: that's the whole repo; name the folders and files the task needs (only the owner widens a brief that far, on its card)`,
        );
    }
    const base = d.base?.trim() || r.repo.defaultBranch;
    // A base off the default branch would carry commits nobody reviewed into the PR (independent review).
    if (base !== r.repo.defaultBranch && /^[0-9a-f]{7,40}$/.test(base) && !(await reader.onDefault(base)))
      problems.push(
        `base: ${base} isn't a commit on ${r.repo.id}'s ${r.repo.defaultBranch} in FUSHI's clone`,
      );
    const parsed = parseBrief(
      {
        goal: d.goal,
        repo: r.repo.id,
        base,
        evidence: d.evidence ?? [],
        ...(d.suspectedLocation ? { suspectedLocation: d.suspectedLocation } : {}),
        task: d.task,
        scope,
        acceptanceTests: d.acceptanceTests,
        ...(r.topicId ? { topic: r.topicId } : {}),
      },
      [r.repo],
      (id) => id === r.topicId || (this.#o.topicExists?.(id) ?? false),
    );
    if (!parsed.ok) problems.push(parsed.reason);
    const paths = await reader.paths().catch(() => [] as string[]);
    if (paths.length >= 20 && problems.length === 0) {
      const covered = paths.filter((p) => covering(scope, p).length > 0).length;
      if (covered / paths.length >= NEARLY_ALL)
        problems.push(
          `scope: it covers ${covered} of the repo's ${paths.length} files, the whole repo in all but name; name what the task needs`,
        );
    }
    if (parsed.ok) {
      // The owner's card shows the whole brief and what it was written from: it must fit, never be cut.
      const card = briefDetail({ kind: "brief", brief: parsed.brief, writer: provenance });
      if (card.length > BRIEF_CARD_MAX)
        problems.push(
          `the brief's card would be ${card.length} characters, over ${BRIEF_CARD_MAX}: shorten the task, the tests or the evidence`,
        );
    }
    if (problems.length > 0 || !parsed.ok)
      return { ok: false, text: `Not passed:\n- ${problems.join("\n- ")}` };
    // Notes, not problems: a glob matching nothing yet (a new file is fine).
    const empty = scope.filter((g) => !paths.some((p) => covering([g], p).length > 0));
    const notes = [
      ...(empty.length > 0
        ? [
            `Globs that match no file at ${reader.commit.slice(0, 12)}: ${empty.join(", ")} (fine for files the change adds; check the spelling otherwise).`,
          ]
        : []),
    ];
    return {
      ok: true,
      brief: parsed.brief,
      text: [
        "Passed. The owner's card will read:",
        "",
        renderBrief(parsed.brief),
        "",
        briefWriterLine(provenance),
        ...(notes.length > 0 ? ["", ...notes] : []),
      ].join("\n"),
    };
  }

  #audit(
    r: BriefWriteRequest,
    p: BriefProvenance,
    o: WriterOutcome<{ brief: Brief; summary: string }>,
  ): void {
    try {
      this.#o.audit?.write({
        actor: "fushid",
        kind: BRIEF_WRITER_AUDIT_KIND,
        decision: o.ok ? "written" : o.why === "gave_up" ? "gave_up" : "failed",
        ...(o.ok ? {} : { reason: o.why }),
        refs: {
          repoId: r.repo.id,
          sessionId: r.sessionId,
          checks: o.checks,
          ms: o.ms,
          ownerMessages: r.owner.length,
          suggested: p.suggestion !== undefined,
          untrusted: p.untrusted,
          ...(o.ok ? { scope: o.result.brief.paths ?? [] } : {}),
          ...(o.costUsd !== undefined ? { costUsd: o.costUsd } : {}),
        },
      });
    } catch (err) {
      this.#o.log?.(`approvals: the brief writer's audit row couldn't be written: ${(err as Error).message}`);
    }
  }
}

/** The brief format, in fushid's words (a doc block of the writer's prompt). */
export const BRIEF_FORMAT = [
  "A brief is what a coding session works from: nothing else from the conversation reaches it.",
  "goal: fix | reproduce. task: what to change, a few sentences. scope: the path globs it may change (a push changing anything else is refused; the owner can widen it on a card). acceptanceTests: the commands that show it is done. base: the default branch, or a commit the owner named. evidence: up to 10 one-line findings with links. suspectedLocation: file:line@commit.",
  "Path globs: relative to the repo's root; `*` within one name, `?` one character, `**` as a whole segment any folders; a folder named in full (`src/pay`), or `src/pay/**`, covers everything in it, while `src/pay/*.go` covers only the .go files right in it. No braces, brackets, `!`, `..` or leading `/`.",
].join("\n");

/** The writer's read tools over the repo at the reader's commit. */
function readTools(reader: RepoReader): ToolDef[] {
  const out = (text: string, isError = false) => ({
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  });
  const bad = (p: string) =>
    p.startsWith("/") || p.split("/").some((s) => s === "." || s === "..") || p.includes("\0");
  return [
    {
      name: "read_repo",
      description: `The repo at commit ${reader.commit.slice(0, 12)}: no \`path\` (or a folder's), its entries; a file's path, its text.`,
      inputSchema: {
        path: z.string().max(500).optional().describe("A folder or a file, relative to the root."),
      },
      handler: async (args: { path?: string }) => {
        const p = (args.path ?? "").replace(/\/+$/, "");
        if (bad(p)) return out("A path relative to the repo's root, with no . or .. parts.", true);
        const entries = await reader.list(p);
        if (entries)
          return out(
            entries.length === 0
              ? "(empty)"
              : entries
                  .map(
                    (e) =>
                      `${e.name}${e.kind === "dir" ? "/" : e.kind === "link" ? " (link)" : e.kind === "submodule" ? " (submodule)" : ""}`,
                  )
                  .join("\n"),
          );
        if (p === "") return out("The repo's root can't be read.", true);
        const f = await reader.read(p);
        if ("missing" in f) return out(`No file or folder ${p} at this commit.`, true);
        if ("binary" in f) return out(`${p} isn't text (${f.bytes} bytes).`, true);
        return out(f.cut ? `${f.text}\n… (cut at ${READ_MAX_BYTES} bytes)` : f.text);
      },
    },
    {
      name: "search_repo",
      description: `Lines holding a text (exact, not a pattern) in the repo at commit ${reader.commit.slice(0, 12)}, as \`path:line:text\`, at most ${SEARCH_MAX_LINES}.`,
      inputSchema: {
        text: z.string().min(2).max(200).describe("The exact text."),
        path: z.string().max(500).optional().describe("Only under this folder."),
      },
      handler: async (args: { text: string; path?: string }) => {
        const p = (args.path ?? "").replace(/\/+$/, "");
        if (bad(p)) return out("A path relative to the repo's root, with no . or .. parts.", true);
        const r = await reader.search(args.text, p === "" ? undefined : p);
        if (r.lines.length === 0) return out("No line holds it.");
        return out(
          `${r.lines.join("\n")}${r.more ? `\n… more than ${SEARCH_MAX_LINES} lines: narrow it` : ""}`,
        );
      },
    },
  ];
}
