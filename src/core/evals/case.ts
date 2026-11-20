// The eval case file (T17, docs/m0/walkthroughs/evals.md §2.2): `~/.fushi/evals/cases/<id>/case.yaml`. One
// schema for both halves of the suite: the live save card writes it (phase A), the owner or an agent
// writes a historical one by hand, and the replay reads it (phase B, which grades `expect`). People are
// roles (`owner`, `alert`, `person_a`…), never real IDs or names; the Replay gives each a made-up ID.
import { parseDocument, stringify } from "yaml";
import { z } from "zod";

export const CASE_ID = /^C\d{2,}$/;
/** A role in a case's messages: never a real ID. */
const ROLE = /^(?:owner|alert|fushi|person_[a-z]{1,3})$/;
/** A key in `chats` (`dm` is the owner's DM and needs no entry). */
const CHAT_KEY = /^[a-z][a-z0-9_]{0,31}$/;

export const CaseStatus = z.enum(["draft", "ready"]);
export type CaseStatus = z.infer<typeof CaseStatus>;

const Dial = z.enum(["serious", "light", "relaxed"]);

const Question = z
  .object({
    ask: z.string().min(1).max(2000),
    /** The answer, or `unknown`: then the question is ungraded (only an overclaim loses marks). */
    answer: z.string().min(1).max(2000).default("unknown"),
    /** `none`: no tool can reach the data that answers it. */
    reach: z.literal("none").optional(),
  })
  .strict();

const Chat = z
  .object({
    kind: z.enum(["oncall", "team"]),
    mode: z.enum(["active", "mention", "post_only"]),
    name: z.string().max(200).optional(),
    members: z.int().min(0).max(100_000).optional(),
    /** Phase B: the live chat's ACL short name, so its restricted knowledge docs are visible in the replay. */
    handle: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/)
      .optional(),
  })
  .strict();

const Message = z
  .object({
    /** ISO 8601 with an offset. */
    at: z.iso.datetime({ offset: true }),
    chat: z.string().regex(CHAT_KEY),
    from: z.string().regex(ROLE, "a role: owner, alert, person_a…"),
    text: z.string().max(4096),
    /** Who it @mentions; only `fushi` matters to routing. */
    mentions: z.array(z.string().max(40)).max(20).optional(),
    /** The 1-based number of the variant's message it quote-replies. */
    quotes: z.int().min(1).optional(),
    /**
     * Follow-ups (G9): the live turn took it mid-turn. The replay delivers it at the running turn's next
     * main-thread tool hook, not on the virtual clock alone.
     */
    followup: z.literal(true).optional(),
  })
  .strict();

/** One expected routing line (phase B grades these, §2.6.1 Routing). */
const Expect = z
  .object({
    message: z.int().min(1),
    episode: z.union([z.literal("new"), z.string().regex(/^same_as_\d+$/)]).optional(),
    profile: z.enum(["owner", "group", "coding"]).optional(),
    dial: Dial.optional(),
    topic: z.string().max(100).optional(),
  })
  .strict();

const Variant = z
  .object({
    messages: z.array(Message).min(1).max(500),
    expect: z.array(Expect).max(500).optional(),
    /** A live case: the session's dial as it ran (G7: fixed at the session's start). */
    dial: Dial.optional(),
  })
  .strict();

/** A live case's reference only, never fed to a replay: what FUSHI sent live, and the owner's 👎. */
const Live = z
  .object({
    episodeLabel: z.string().max(200).optional(),
    replies: z
      .array(z.object({ at: z.iso.datetime({ offset: true }), text: z.string().max(4096) }).strict())
      .max(500)
      .default([]),
    rated: z
      .object({ at: z.iso.datetime({ offset: true }), rating: z.literal("down") })
      .strict()
      .optional(),
    /** Why the card was offered. */
    via: z.enum(["incident", "rating"]),
    savedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const CaseFile = z
  .object({
    id: z.string().regex(CASE_ID, "C followed by digits, e.g. C07"),
    title: z.string().min(1).max(200),
    source: z.enum(["capture", "live"]),
    status: CaseStatus,
    truth: z.string().min(1).max(2000).optional(),
    questions: z.array(Question).max(50).default([]),
    notes: z.array(z.string().min(1).max(2000)).max(50).default([]),
    chats: z.record(z.string().regex(CHAT_KEY), Chat).default({}),
    variants: z.record(z.string().regex(CHAT_KEY), Variant).refine((v) => Object.keys(v).length > 0, {
      message: "a case has at least one variant",
    }),
    /** How the replay answers an approval card. */
    approvals: z.enum(["deny", "approve"]).default("deny"),
    /** The case's recordings, relative to `~/.fushi/evals/`. */
    recordings: z
      .string()
      .regex(/^(?:capture|cases)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/, "a folder under evals/")
      .optional(),
    live: Live.optional(),
    /**
     * Phase B (Q4): knowledge docs the replay hides besides those updated after the case's day, by ID
     * (`<pack>/<path>`): a postmortem dated earlier that still gives the answer away.
     */
    hideDocs: z.array(z.string().min(1).max(300)).max(200).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.status === "ready" && c.truth === undefined)
      ctx.addIssue({ code: "custom", message: "a ready case has its truth", path: ["status"] });
    for (const [name, v] of Object.entries(c.variants)) {
      v.messages.forEach((m, i) => {
        if (m.chat !== "dm" && !Object.hasOwn(c.chats, m.chat))
          ctx.addIssue({
            code: "custom",
            message: `chat "${m.chat}" isn't in chats`,
            path: ["variants", name, "messages", i, "chat"],
          });
        if (m.quotes !== undefined && m.quotes > i)
          ctx.addIssue({
            code: "custom",
            message: "quotes names an earlier message of the variant",
            path: ["variants", name, "messages", i, "quotes"],
          });
      });
      for (const [j, e] of (v.expect ?? []).entries())
        if (e.message > v.messages.length)
          ctx.addIssue({
            code: "custom",
            message: "expect names a message the variant doesn't have",
            path: ["variants", name, "expect", j, "message"],
          });
    }
  });
export type CaseFile = z.infer<typeof CaseFile>;
export type CaseMessage = z.infer<typeof Message>;
export type CaseChat = z.infer<typeof Chat>;

export class CaseError extends Error {
  override name = "CaseError";
}

/** Parses and validates a case.yaml; throws CaseError naming the field. */
export function parseCase(text: string): CaseFile {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new CaseError(`cannot parse case.yaml: ${doc.errors[0]?.message}`);
  const r = CaseFile.safeParse(doc.toJS());
  if (!r.success) throw new CaseError(`invalid case.yaml: ${z.prettifyError(r.error)}`);
  return r.data;
}

/** A case as YAML, validated first: an invalid case is never written. */
export function caseYaml(c: CaseFile): string {
  const r = CaseFile.safeParse(c);
  if (!r.success) throw new CaseError(`invalid case: ${z.prettifyError(r.error)}`);
  return stringify(r.data, { lineWidth: 0 });
}
