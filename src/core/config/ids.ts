// Internal IDs (T3): how the core names a person, chat or tenant, `<adapter>:<platform id>`, e.g. `slack:U1`.
// The core never looks inside one; only the adapter maps it to and from the platform's ID. The adapters an ID
// may name are the keys of the module map fushid was given (src/daemon/modules.ts); the core knows none.
import { z } from "zod";

const MAX_LEN = 256;
const SHAPE = /^([a-z][a-z0-9]{0,31}):(\S+)$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f]/;

export type IdCheck = { ok: true; adapter: string } | { ok: false; reason: string };

/** `value` as an internal ID whose prefix is one of `adapters` (the module map's names); any other is refused. */
export function checkInternalId(value: string, adapters: readonly string[]): IdCheck {
  if (value.length > MAX_LEN) return { ok: false, reason: `longer than ${MAX_LEN} characters` };
  if (CONTROL.test(value)) return { ok: false, reason: "contains control characters" };
  const m = SHAPE.exec(value);
  if (!m?.[1]) return { ok: false, reason: `"${value}" has no adapter prefix (want <adapter>:<id>)` };
  if (!adapters.includes(m[1])) {
    return {
      ok: false,
      reason: `"${value}" has unknown adapter prefix "${m[1]}" (known: ${adapters.join(", ")})`,
    };
  }
  return { ok: true, adapter: m[1] };
}

/** Internal-ID schemas' definitions, which their `.describe()` and `.optional()` copies share. */
const ID_DEFS = new WeakSet<object>();

/** A zod schema for an internal ID with one of `adapters` as its prefix. */
export function internalId(adapters: readonly string[]) {
  const s = z.string().superRefine((value, ctx) => {
    const r = checkInternalId(value, adapters);
    if (!r.ok) ctx.addIssue({ code: "custom", message: r.reason });
  });
  ID_DEFS.add(s._zod.def);
  return s;
}

/** Whether a schema is an internal ID's (tools/gen-config-ref.ts names the type in the config reference). */
export const isInternalId = (s: { _zod: { def: object } }): boolean => ID_DEFS.has(s._zod.def);
