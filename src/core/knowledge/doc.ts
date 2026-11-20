// A knowledge doc (T14, walkthrough knowledge.md §2.3): markdown with a YAML header (title, owner, updated,
// class, audience, summary, link). The header decides who may read it: `group-safe` (the owner's DM and
// every allowlisted group), `restricted` (the DM and the chats its `audience` names by their ACL handle) or
// `owner-only` (the DM only; also a doc without a class). Checked at load; a doc that fails is left out.
// A doc with `from: {repo, paths}` (§2.8) keeps its header and takes its body from those tracked files of a
// registered repo, read at the repo's read commit (./refs.ts); its own body is a local note shown first.
import { parse } from "yaml";
import { z } from "zod";
import { CHAT_HANDLE, REPO_ID, REPO_PATH } from "../config/schema.ts";

export const DOC_CLASSES = ["group-safe", "restricted", "owner-only"] as const;
export type DocClass = (typeof DOC_CLASSES)[number];

export const MAX_DOC_BYTES = 256 * 1024;

const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !/[\r\n]/.test(s), "one line");

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const Header = z
  .object({
    title: oneLine(120),
    owner: oneLine(80),
    updated: z
      .union([z.string(), z.date()])
      .optional()
      .transform((v, ctx) => {
        if (v === undefined) return undefined;
        const s = v instanceof Date ? v.toISOString().slice(0, 10) : v;
        if (!DATE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
          ctx.addIssue({ code: "custom", message: "updated: a date, YYYY-MM-DD" });
          return z.NEVER;
        }
        return s;
      }),
    class: z.enum(DOC_CLASSES).optional(),
    /**
     * `reference` (the default): durable knowledge (architecture, metric guides), valid whatever its date.
     * `incident`: drawn from one incident (a postmortem); the eval's replay hides it for earlier cases.
     */
    kind: z.enum(["reference", "incident"]).optional(),
    audience: z.array(z.string().regex(CHAT_HANDLE, "a chat's short name")).min(1).max(20).optional(),
    summary: oneLine(300).optional(),
    link: z
      .string()
      .max(2000)
      .refine((s) => /^https:\/\/[^\s]+$/.test(s), "link: an https:// URL")
      .optional(),
    /** §2.8: the body comes from these tracked files of a registered repo, at its read commit. */
    from: z
      .object({
        repo: z.string().regex(REPO_ID, "a registered repo's id"),
        paths: z
          .array(REPO_PATH)
          .min(1)
          .max(10)
          .refine((l) => new Set(l).size === l.length, "paths must be unique"),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((h, ctx) => {
    if (h.from && h.updated !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["updated"],
        message: "a doc with `from` takes its date from the repo: no updated",
      });
    if (!h.from && h.updated === undefined)
      ctx.addIssue({ code: "custom", path: ["updated"], message: "no `updated` in its header" });
    if (h.class === "restricted" && !h.audience)
      ctx.addIssue({ code: "custom", path: ["audience"], message: "a restricted doc names its audience" });
    if (h.class !== "restricted" && h.audience)
      ctx.addIssue({ code: "custom", path: ["audience"], message: "only a restricted doc has an audience" });
  });

export interface Doc {
  /** `<pack>/<path without .md>`. */
  id: string;
  pack: string;
  /** Relative to the pack's `knowledge/` folder. */
  path: string;
  title: string;
  owner: string;
  updated: string;
  /** `reference` (durable) or `incident` (from one incident): the eval hides only the latter by date. */
  kind: "reference" | "incident";
  class: DocClass;
  audience: readonly string[];
  summary?: string;
  link?: string;
  /** §2.8: a doc whose body comes from a registered repo's tracked files. */
  from?: { repo: string; paths: readonly string[] };
  /** A `from` doc's own body (a local note), shown before the files. */
  note?: readonly string[];
  /** A doc read from a repo (a `from` doc, or a repo's own `knowledge` path): what was read, at which commit. */
  source?: DocSource;
  /** The body (after the header), line by line. */
  lines: readonly string[];
  /** Lowercased, for search. */
  lower: { title: string; summary: string; headings: string; body: string };
}

/** Where a repo-read doc's body came from. */
export interface DocSource {
  repo: string;
  /** The commit read; undefined when the repo's read commit couldn't be found. */
  commit?: string;
  /** Each file read: its repo path and the sha256 of its content. */
  files: ReadonlyArray<{ path: string; hash: string }>;
  /** Why the doc can't be read now (the repo or a path is missing): its body says so. */
  unavailable?: string;
}

export type ParsedDoc = { ok: true; doc: Doc; warnings: string[] } | { ok: false; reason: string };

export interface DocChecks {
  /** Known secret values: a doc holding one is refused. */
  secrets: Iterable<string>;
  /** Person-identifying patterns: a group-safe or restricted doc holding one becomes owner-only. */
  identifiers: ReadonlyArray<{ name: string; regex: RegExp }>;
  /** Today, `YYYY-MM-DD`: `updated` may not be later. */
  today: string;
}

const SECRET_MIN = 6;

/** Parses and checks one doc's file text. */
export function parseDoc(pack: string, path: string, text: string, checks: DocChecks): ParsedDoc {
  if (Buffer.byteLength(text, "utf8") > MAX_DOC_BYTES)
    return { ok: false, reason: `larger than ${MAX_DOC_BYTES / 1024} KiB` };
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { ok: false, reason: "no header (YAML front matter between --- lines)" };
  let raw: unknown;
  try {
    raw = parse(m[1] as string);
  } catch (err) {
    return { ok: false, reason: `header isn't YAML: ${(err as Error).message.split("\n")[0]}` };
  }
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, reason: "the header isn't a YAML mapping" };
  const needs =
    (raw as Record<string, unknown>).from === undefined ? ["title", "owner", "updated"] : ["title", "owner"];
  for (const k of needs)
    if ((raw as Record<string, unknown>)[k] === undefined)
      return { ok: false, reason: `no \`${k}\` in its header` };
  const h = Header.safeParse(raw);
  if (!h.success) {
    const i = h.error.issues[0];
    const where = i?.path.length ? `${i.path.join(".")}: ` : "";
    const what =
      i?.code === "unrecognized_keys" ? `unknown field ${i.keys.join(", ")}` : (i?.message ?? "bad");
    return { ok: false, reason: `header ${where}${what}`.replace(/: header/, "") };
  }
  const header = h.data;
  if (header.updated !== undefined && header.updated > checks.today)
    return { ok: false, reason: "updated is in the future" };
  if (holdsSecret(text, checks.secrets)) return { ok: false, reason: "holds a known secret value" };
  const warnings: string[] = [];
  let cls: DocClass = header.class ?? "owner-only";
  if (!header.class) warnings.push("no class in its header: loaded as owner-only");
  const demoted = demotion(text, cls, checks.identifiers);
  if (demoted) {
    warnings.push(demoted);
    cls = "owner-only";
  }
  const body = text.slice(m[0].length);
  const lines = body.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const id = `${pack}/${path.replace(/\.md$/i, "")}`;
  const doc = withBody(
    {
      id,
      pack,
      path,
      title: header.title,
      owner: header.owner,
      // A `from` doc's date is its files' last change, set when they are read (./refs.ts).
      updated: header.updated ?? UNKNOWN_DATE,
      kind: header.kind ?? "reference",
      class: cls,
      audience: cls === "restricted" ? (header.audience ?? []) : [],
      ...(header.summary ? { summary: header.summary } : {}),
      ...(header.link ? { link: header.link } : {}),
      ...(header.from ? { from: header.from, note: lines } : {}),
      lines: [],
      lower: { title: "", summary: "", headings: "", body: "" },
    },
    lines,
  );
  return { ok: true, warnings, doc };
}

/** The pack name repos' own knowledge docs carry (`repo/<repo>/<path>`, §2.8); no pack may take it. */
export const REPO_DOCS_PACK = "repo";

/** A repo-read doc's date before its files are read. */
export const UNKNOWN_DATE = "unknown";

/** Whether `text` holds a known secret value (one of 6 characters or more). */
export function holdsSecret(text: string, secrets: Iterable<string>): boolean {
  for (const v of secrets) if (v.length >= SECRET_MIN && text.includes(v)) return true;
  return false;
}

/** Why a group-safe or restricted doc with this text loads as owner-only, or undefined. */
export function demotion(
  text: string,
  cls: DocClass,
  identifiers: DocChecks["identifiers"],
): string | undefined {
  if (cls === "owner-only") return undefined;
  const hit = identifiers.find((p) => p.regex.test(text));
  return hit ? `loaded as owner-only (${hit.name} in a ${cls} doc)` : undefined;
}

/** The doc with `lines` as its body, its search fields recomputed. */
export function withBody(doc: Doc, lines: readonly string[]): Doc {
  const body = lines.join("\n");
  const headings = lines.filter((l) => /^#{1,6}\s/.test(l)).join("\n");
  return {
    ...doc,
    lines,
    lower: {
      title: doc.title.toLowerCase(),
      summary: (doc.summary ?? "").toLowerCase(),
      headings: headings.toLowerCase(),
      body: body.toLowerCase(),
    },
  };
}
