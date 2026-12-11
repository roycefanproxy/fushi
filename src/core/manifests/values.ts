// Argument value checks for tool manifests (T8). Pure; shared by the schema (defaults) and the argv builder.
import type { ArgSpec } from "./args.ts";
import { checkExpression } from "./expression.ts";

/** A checked value, before rendering into argv. Repo values are registry ids, resolved by the builder. */
export type Checked =
  | { ok: true; kind: "text"; text: string }
  | { ok: true; kind: "int"; value: number }
  | { ok: true; kind: "duration"; seconds: number }
  | { ok: true; kind: "repo"; id: string }
  | { ok: false; reason: string };

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const DURATION = /^([1-9][0-9]{0,8})([smhdw])$/;

/** Seconds in a duration such as `30m`, `24h` or `90d`; undefined when the text isn't one. */
export function durationSeconds(text: string): number | undefined {
  const m = DURATION.exec(text);
  if (!m?.[1] || !m[2]) return undefined;
  const unit = UNIT_SECONDS[m[2]];
  return unit === undefined ? undefined : Number(m[1]) * unit;
}

const COMMIT = /^[0-9a-f]{40}$/;
const REPO_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** C0 controls and DEL, except tab, newline and carriage return (line breaks are checked separately). */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return true;
  }
  return false;
}
const LINE_BREAK = /[\r\n\u2028\u2029]/u;

const fail = (reason: string): Checked => ({ ok: false, reason });

function checkText(raw: unknown, maxLen: number, noNewlines: boolean): Checked {
  if (typeof raw !== "string") return fail("must be a string");
  if (raw.length === 0) return fail("must not be empty");
  if (raw.length > maxLen) return fail(`longer than ${maxLen} characters`);
  if (hasControl(raw)) return fail("contains control characters");
  if (noNewlines && LINE_BREAK.test(raw)) return fail("must be a single line");
  return { ok: true, kind: "text", text: raw };
}

/** What a `noFileRef` value never starts with: `@` (a file's contents), `/`, `~`, `..`, `./` or `file:` (a path). */
const FILE_LIKE = /^(?:[@/~]|\.\.|\.\/|file:)/i;
/** A relative path that climbs out of the folder it starts in: `/../` inside it, or `/..` at its end. */
const CLIMBS = /\/\.\.(?:\/|$)/;

/**
 * A `noFileRef` argument's value (./args.ts): never one that starts like a file reference or a path (`@…`,
 * `/…`, `~…`, `..…`, `./…`, `file:…`, any case), climbs out of a folder (`a/../…`, `…/..`) or is `-`, which a
 * CLI may read as a file, a path or standard input and so put a local file's text where the value goes. A `/`
 * mid-text goes: markdown that mentions `a/b` or a path further in.
 */
function fileRefCheck(c: Checked): Checked {
  if (!c.ok || c.kind !== "text") return c;
  return FILE_LIKE.test(c.text) || CLIMBS.test(c.text) || c.text === "-"
    ? fail(
        "must not start with @, /, ~, .. or file:, or be -, nor climb out of a folder with /../ (the program could read it as a file, a path or standard input)",
      )
    : c;
}

/** Checks one value against its declared type. Registry membership for `repo` is checked by the builder. */
export function checkValue(spec: ArgSpec, raw: unknown): Checked {
  switch (spec.type) {
    case "enum":
      if (typeof raw !== "string" || !spec.values.includes(raw)) {
        return fail(`must be one of: ${spec.values.join(", ")}`);
      }
      return { ok: true, kind: "text", text: raw };
    case "pattern": {
      const text = checkText(raw, spec.maxLen, true);
      if (!text.ok || text.kind !== "text") return text;
      if (!new RegExp(`^(?:${spec.regex})$`, "u").test(text.text)) {
        return fail(`does not match the allowed pattern ${spec.regex}`);
      }
      return spec.noFileRef ? fileRefCheck(text) : text;
    }
    case "string": {
      const text = checkText(raw, spec.maxLen, spec.noNewlines);
      return spec.noFileRef ? fileRefCheck(text) : text;
    }
    case "int":
      if (typeof raw !== "number" || !Number.isSafeInteger(raw)) return fail("must be a whole number");
      if (raw < spec.min || raw > spec.max) return fail(`must be between ${spec.min} and ${spec.max}`);
      return { ok: true, kind: "int", value: raw };
    case "duration": {
      if (typeof raw !== "string") return fail("must be a duration such as 30m, 24h or 7d");
      const seconds = durationSeconds(raw);
      if (seconds === undefined) return fail("must be a duration such as 30m, 24h or 7d");
      const max = durationSeconds(spec.max) ?? 0;
      if (seconds > max) return fail(`must be at most ${spec.max}`);
      return { ok: true, kind: "duration", seconds };
    }
    case "repo":
      if (typeof raw !== "string" || !REPO_ID.test(raw)) return fail("must be a registered repo id");
      return { ok: true, kind: "repo", id: raw };
    case "commit": {
      if (typeof raw !== "string") return fail("must be a full 40-character commit hash");
      const lower = raw.toLowerCase();
      if (!COMMIT.test(lower)) return fail("must be a full 40-character commit hash");
      return { ok: true, kind: "text", text: lower };
    }
    case "expression": {
      // Its canonical text, never the session's own (./expression.ts).
      const checked = checkExpression(spec, raw);
      return checked.ok ? { ok: true, kind: "text", text: checked.text } : fail(checked.reason);
    }
  }
}
