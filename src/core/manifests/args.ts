// Argument specs of tool manifests (T8): one schema per argument type. Its own module so the schema
// (./schema.ts) and the value checks (./values.ts) share it without importing each other.
import { z } from "zod";
import { FIELD_PATH } from "../config/fieldpath.ts";
import { REPO_ID, REPO_PATH } from "../config/schema.ts";

const DURATION = /^[1-9][0-9]{0,8}[smhdw]$/;

const common = {
  description: z.string().min(1).max(500).optional(),
  /** Absent optional arguments drop their whole argv element (or use `default`). */
  optional: z.boolean().default(false),
};

const FieldPath = z.string().min(1).max(200).regex(FIELD_PATH, "a field path like zones[].aliases[]");

/**
 * Where an enum argument's aliases are (skills walkthrough §4c): a tracked YAML or JSON file of a
 * registered repo, read at the repo's read commit. `each` finds the entries; in each entry, `value` is the
 * one canonical value (one of the enum's `values`) and every `names` path holds alias names (a string or a
 * list of strings). A call that gives an alias runs with its canonical value. `skip` lists values the file
 * has that the argument deliberately doesn't take: their entries are left out without a warning (never one
 * of `values`; checked with the enum in ./schema.ts).
 */
export const EnumAliases = z
  .object({
    from: z
      .object({
        repo: z.string().regex(REPO_ID, "a registered repo id"),
        path: REPO_PATH.refine((p) => /\.(?:ya?ml|json)$/i.test(p), "a .yaml, .yml or .json file"),
      })
      .strict(),
    each: FieldPath,
    value: FieldPath,
    names: z
      .array(FieldPath)
      .min(1)
      .max(8)
      .refine((n) => new Set(n).size === n.length, "names paths must be unique"),
    skip: z
      .array(z.string().min(1).max(200))
      .max(50)
      .refine((s) => new Set(s).size === s.length, "skip entries must be unique")
      .optional(),
  })
  .strict();
export type EnumAliases = z.infer<typeof EnumAliases>;

const EnumArg = z
  .object({
    type: z.literal("enum"),
    values: z
      .array(z.string().min(1).max(200))
      .min(1)
      .refine((v) => new Set(v).size === v.length, "enum values must be unique"),
    default: z.string().optional(),
    aliases: EnumAliases.optional(),
    ...common,
  })
  .strict();

const PatternArg = z
  .object({
    type: z.literal("pattern"),
    /** Matched against the whole value (anchored), with the `u` flag. */
    regex: z.string().min(1).max(500),
    maxLen: z.int().min(1).max(4096),
    default: z.string().optional(),
    ...common,
  })
  .strict();

const IntArg = z
  .object({
    type: z.literal("int"),
    min: z.int(),
    max: z.int(),
    default: z.int().optional(),
    ...common,
  })
  .strict();

const DurationArg = z
  .object({
    type: z.literal("duration"),
    max: z.string().regex(DURATION, "duration like 30m, 24h or 7d"),
    default: z.string().regex(DURATION).optional(),
    ...common,
  })
  .strict();

const StringArg = z
  .object({
    type: z.literal("string"),
    maxLen: z.int().min(1).max(65536),
    noNewlines: z.boolean().default(true),
    default: z.string().optional(),
    ...common,
  })
  .strict();

const RepoArg = z.object({ type: z.literal("repo"), ...common }).strict();
const CommitArg = z.object({ type: z.literal("commit"), ...common }).strict();

export const ArgSpec = z.discriminatedUnion("type", [
  EnumArg,
  PatternArg,
  IntArg,
  DurationArg,
  StringArg,
  RepoArg,
  CommitArg,
]);
export type ArgSpec = z.infer<typeof ArgSpec>;
export type EnumArgSpec = Extract<ArgSpec, { type: "enum" }>;
export type ArgType = ArgSpec["type"];
