// Enum arguments that take aliases (skills walkthrough §4c): the pure part. A table is compiled from a
// mapping file's parsed content; the argv builder (./build.ts) asks it for a value that isn't one of the
// enum's own. Reading the file at a repo's read commit is the knowledge side's (src/core/knowledge/aliases.ts).
import { valuesAt } from "../config/fieldpath.ts";
import type { EnumAliases, EnumArgSpec } from "./args.ts";

/** The most alias names one table holds; the rest are left out (and warned about). */
export const MAX_ALIAS_NAMES = 50_000;
const NAME_MAX = 200;

/** One alias's answer: its canonical value, or the values it names when it names more than one. */
export type AliasHit = { value: string } | { ambiguous: string[] };

export interface AliasTable {
  /** `<repo>:<path>`, for messages. */
  source: string;
  /** The commit the mapping was read at. */
  commit: string;
  /** An alias, matched without regard to case; undefined when it isn't one. */
  get(name: string): AliasHit | undefined;
}

/** A table, or why an argument's aliases can't be used now (its repo or file is missing, say). */
export type AliasTableState = AliasTable | { unavailable: string; source: string };

/** What the argv builder reads: the table for an enum argument that declares `aliases`. */
export interface AliasLookup {
  table(arg: EnumArgSpec & { aliases: EnumAliases }): AliasTableState;
}

/** An alias lookup kept up to date: `refresh` re-reads what moved (cheap when nothing did). */
export interface ArgAliases extends AliasLookup {
  refresh(): Promise<void>;
}

/** `<repo>:<path>`. */
export const aliasSource = (a: EnumAliases): string => `${a.from.repo}:${a.from.path}`;

/** What makes two arguments share a table: the same mapping, read the same way, for the same values. */
export function aliasKey(arg: EnumArgSpec & { aliases: EnumAliases }): string {
  const a = arg.aliases;
  // `skip` only when declared, so the key (and the owner's notice slot) of an argument without one is unchanged.
  const key: unknown[] = [a.from.repo, a.from.path, a.each, a.value, a.names, arg.values];
  if (a.skip !== undefined) key.push(a.skip);
  return JSON.stringify(key);
}

/** Whether a tool has an enum argument that takes aliases. */
export const hasAliases = (args: Record<string, { type: string; aliases?: unknown }>): boolean =>
  Object.values(args).some((a) => a.type === "enum" && a.aliases !== undefined);

const fold = (s: string) => s.toLowerCase();
const isName = (s: string) => s !== "" && s.length <= NAME_MAX && !/[\p{Cc}\p{Cf}]/u.test(s);

/**
 * Compiles the table of one enum argument from its mapping file's content. Only entries whose canonical
 * value is one of `values` count; one whose value is in `skip` is left out silently, any other outside
 * value with a warning. An alias naming two values (ignoring case, the enum's own values included) is kept
 * as ambiguous, so a call that gives it is refused. Each problem is one warning line; `notes` are lesser
 * remarks (a `skip` entry the file doesn't have), logged but not told to the owner.
 */
export function compileAliases(
  data: unknown,
  arg: EnumArgSpec & { aliases: EnumAliases },
  commit: string,
): { table: AliasTable; warnings: string[]; notes: string[]; names: number } {
  const a = arg.aliases;
  const values = new Set(arg.values);
  const skip = new Set(a.skip ?? []);
  const skipped = new Set<string>();
  const byName = new Map<string, { shown: string; values: Set<string> }>();
  const outside = new Set<string>();
  let malformed = 0;
  let dropped = 0;
  for (const entry of valuesAt(data, a.each)) {
    const canon = valuesAt(entry, a.value).filter((v): v is string => typeof v === "string");
    if (canon.length !== 1) {
      malformed++;
      continue;
    }
    const value = (canon[0] as string).trim();
    if (!values.has(value)) {
      if (skip.has(value)) skipped.add(value);
      else outside.add(value.slice(0, 60));
      continue;
    }
    for (const p of a.names)
      for (const n of valuesAt(entry, p)) {
        if (typeof n !== "string" || !isName(n.trim())) continue;
        const name = n.trim();
        const k = fold(name);
        const hit = byName.get(k);
        if (hit) hit.values.add(value);
        else if (byName.size < MAX_ALIAS_NAMES) byName.set(k, { shown: name, values: new Set([value]) });
        else dropped++;
      }
  }
  // An alias that is also one of the values (ignoring case) names that value too.
  for (const v of arg.values) byName.get(fold(v))?.values.add(v);
  const ambiguous = [...byName.values()].filter((h) => h.values.size > 1);
  const names = byName.size;
  // The values themselves, in any case, name themselves (an alias's spelling never hides a value).
  for (const v of arg.values)
    if (!byName.has(fold(v))) byName.set(fold(v), { shown: v, values: new Set([v]) });

  const source = aliasSource(a);
  const warnings: string[] = [];
  const list = (xs: readonly string[], max = 10) =>
    `${xs.slice(0, max).join(", ")}${xs.length > max ? ` (+${xs.length - max} more)` : ""}`;
  if (ambiguous.length > 0)
    warnings.push(
      `${ambiguous.length} alias${ambiguous.length > 1 ? "es name" : " names"} more than one value, so ${ambiguous.length > 1 ? "they are" : "it is"} refused: ${list(
        ambiguous.map((h) => `${h.shown} (${[...h.values].sort().join(", ")})`),
      )}`,
    );
  if (outside.size > 0)
    warnings.push(
      `entries with a value that isn't one of the argument's values are left out: ${list([...outside].sort())}`,
    );
  if (malformed > 0)
    warnings.push(
      `${malformed} entr${malformed > 1 ? "ies have" : "y has"} no single text value at \`${a.value}\` and ${malformed > 1 ? "are" : "is"} left out`,
    );
  if (dropped > 0) warnings.push(`past ${MAX_ALIAS_NAMES} names, ${dropped} more are left out`);
  const stale = [...skip].filter((v) => !skipped.has(v)).sort();
  const notes =
    stale.length > 0
      ? [`skip lists ${list(stale.map((v) => v.slice(0, 60)))}, which the file doesn't have`]
      : [];

  return {
    table: {
      source,
      commit,
      get(name: string): AliasHit | undefined {
        const h = byName.get(fold(name.trim()));
        if (!h) return undefined;
        const vs = [...h.values].sort();
        return vs.length === 1 ? { value: vs[0] as string } : { ambiguous: vs };
      },
    },
    warnings,
    notes,
    names,
  };
}
