// Argument specs of tool manifests (T8): one schema per argument type. Its own module so the schema
// (./schema.ts) and the value checks (./values.ts) share it without importing each other.
import { z } from "zod";

const DURATION = /^[1-9][0-9]{0,8}[smhdw]$/;

const common = {
  description: z.string().min(1).max(500).optional(),
  /** Absent optional arguments drop their whole argv element (or use `default`). */
  optional: z.boolean().default(false),
};

const EnumArg = z
  .object({
    type: z.literal("enum"),
    values: z
      .array(z.string().min(1).max(200))
      .min(1)
      .refine((v) => new Set(v).size === v.length, "enum values must be unique"),
    default: z.string().optional(),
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
export type ArgType = ArgSpec["type"];
