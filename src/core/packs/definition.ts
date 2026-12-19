// A pack tool's full definition, for an owner session that changes it (owner decision 2026-12-14, the
// config-requests walkthrough §3.5 "Reading a tool's definition"): `pack_request show` with `pack` and `tool`.
// Asked to change a fixed message inside a tool's command, a session could see the tool's field names, its
// program and its subcommand words, but not their values, so it asked the owner to paste the command.
//
// The definition is the tool as the loader loaded it (`ToolSpec`), never a file of the pack's folder: every
// field, in the order a tools.yaml writes them, defaults filled in, fushid's own fields (`packHash`, the
// resolved `programEnv`) left out. Every string goes through `hides` first, and is written `HIDDEN` whole
// when it holds a FUSHI secret loaded now (the scan the loader gives pack docs, ../knowledge/doc.ts
// `holdsSecret`), a piece of one (`SECRET_PIECE` characters), or looks like a credential
// (../process/envshape.ts `secretValueReason`: a JWT, a bearer token, a PEM block, a URL with a password, a
// long random token). A command's or a check's items then go through `maskArg` (security review
// 2026-12-14): the value of an option or a `key=value` whose name holds a credential word (`CREDENTIAL_NAMES`:
// `--token=`, `--api-key=`, `password=`, a header `X-Api-Key: …`), the item after such an option written as
// two (`--token`, `<value>`), and, anywhere in a literal, a run of 32 or more hex digits, a UUID, a base64 or
// base64url run of 24 or more characters mixing letters and digits, and a link's path segment or query
// value of 20 or more `[A-Za-z0-9_-]` that looks random. Each is written `HIDDEN` in place. pack.yaml's fixed
// environment for the tool's program (`programs.<p>.env`) is shown by the owner's classification (owner
// decision 2026-12-19, clean writers step 1): an `editable` or `visible` value whole, a `secret` one, or one
// no list names, `HIDDEN`; and a classified value that holds a FUSHI secret or looks like a credential
// (`hides`) is `HIDDEN` too, with a warning that its classification looks wrong. The tool's own `env` holds
// names only (the values come from fushid's environment at run time). The rest is written out as `visible`
// writes a card's text, so an invisible character shows as `\u{…}`.
//
// `hideText` hides the same things in text a program printed (a pack's self-check's output, which reaches the
// session that asked: ./install.ts), line by line and word by word.
//
// It is a heuristic: a secret written straight into a command literal in no shape it knows is still shown.
// Pack authors keep secrets in a tool's `env` or a credential file, never in its command.
//
// A `change` value holding `HIDDEN`, or a written-out character (`\u{…}`, `\uXXXX`), is refused as the
// session's own draft (`copiedPlaces`, ./draft.ts): a session that copied a list from a definition would
// otherwise write the mark, or the escape's text, over the owner's value.
import { stringify } from "yaml";
import { holdsSecret } from "../knowledge/doc.ts";
import { type EnvClass, ToolSpec } from "../manifests/schema.ts";
import { CREDENTIAL_NAMES, secretValueReason } from "../process/envshape.ts";
import { visible } from "./visible.ts";

/** What a definition shows in place of a value FUSHI hides. */
export const HIDDEN = "<hidden>";

/** A definition's YAML, at most (characters): a longer one is refused, never cut. */
export const DEFINITION_MAX_CHARS = 24_000;

/** The tool's fields in the order a tools.yaml writes them: the schema's. */
const FIELD_ORDER: readonly string[] = Object.keys(ToolSpec.shape);

/** fushid's own fields on a loaded tool, never written in a tools.yaml. */
const FUSHID_FIELDS = new Set(["packHash", "programEnv"]);

/** A piece of a loaded secret this long, anywhere in a string, hides the string. */
export const SECRET_PIECE = 12;

/**
 * Whether FUSHI hides `text` whole: it holds a secret FUSHI has loaded or a `SECRET_PIECE`-character piece of
 * one, or looks like a credential.
 */
export function hides(text: string, secrets: readonly string[]): boolean {
  return holdsSecret(text, secrets) || holdsPiece(text, secrets) || secretValueReason(text) !== undefined;
}

function holdsPiece(text: string, secrets: readonly string[]): boolean {
  for (const v of secrets)
    for (let i = 0; i + SECRET_PIECE <= v.length; i++)
      if (text.includes(v.slice(i, i + SECRET_PIECE))) return true;
  return false;
}

/**
 * Whether an option's or a key's name holds a credential word (`CREDENTIAL_NAMES`, any case, `-`, `_` and
 * `.` alike): `--token`, `--api-key`, `password`, `X-Api-Key`. A `no-` option turns one off: not one.
 */
export function credentialWord(name: string): boolean {
  const n = name.replace(/^-+/, "").toUpperCase().replace(/[-.]/g, "_");
  if (n === "" || n.startsWith("NO_")) return false;
  return CREDENTIAL_NAMES.some((r) => r.test(n) || r.test(`_${n}`));
}

/** A value that is one placeholder: the session's argument, not a fixed value. */
const PLACEHOLDER_ONLY = /^\{[A-Za-z][A-Za-z0-9]{0,31}(?::ago)?\}$/;
/** An item's leading guards (`{if:…}`), as written. */
const LEAD_GUARDS = /^(?:\{if:[^{}]*\})*/;
/** A link, in a literal. */
const LINK = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const UUID = /(?<![A-Za-z0-9])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const HEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const BASE64 = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,}={0,2}/g;
/** A name, then `=` or `:`, then its value, inside a literal: a query's `token=…`, a header's `X-Api-Key: …`. */
const ASSIGNED = /(^|[\s?&;,"'(=])(-{0,2}[A-Za-z][A-Za-z0-9_.-]*)(\s*[:=]\s*)([^\s&;,"'{}()<>]+)/g;

/** A base64 run that looks random: upper and lower case and digits, or letters and a quarter digits. */
function randomRun(run: string): boolean {
  const core = run.replace(/^[-/]+|=+$/g, "");
  if (core.length < 24) return false;
  const upper = /[A-Z]/.test(core);
  const lower = /[a-z]/.test(core);
  const digits = core.replace(/[^0-9]/g, "").length;
  return (
    (upper && lower && digits > 0) ||
    ((upper || lower) && digits * 4 >= core.replace(/[^A-Za-z0-9]/g, "").length)
  );
}

/** A link's path segment or query value that looks random: 20 or more `[A-Za-z0-9_-]`, mixed case or digits. */
function randomSegment(x: string): boolean {
  return /^[A-Za-z0-9_-]{20,}$/.test(x) && ((/[A-Z]/.test(x) && /[a-z]/.test(x)) || /[0-9]/.test(x));
}

/** A link with each random-looking path segment and query value written `HIDDEN`. */
function maskLink(link: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/is.exec(link);
  if (!m) return link;
  const seg = (x: string) => (randomSegment(x) ? HIDDEN : x);
  const path = (m[2] ?? "").split("/").map(seg).join("/");
  const query = m[3]
    ? `?${m[3]
        .slice(1)
        .split("&")
        .map((kv) => {
          const i = kv.indexOf("=");
          return i < 0 ? seg(kv) : kv.slice(0, i + 1) + seg(kv.slice(i + 1));
        })
        .join("&")}`
    : "";
  return `${m[1]}${path}${query}${m[4] ?? ""}`;
}

/** Literal text with each value FUSHI hides by its shape or its name written `HIDDEN`. */
function maskText(text: string): string {
  const shapes = (x: string) =>
    x
      .replace(UUID, HIDDEN)
      .replace(HEX, HIDDEN)
      .replace(BASE64, (r) => (randomRun(r) ? HIDDEN : r));
  let out = "";
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    out += shapes(text.slice(last, m.index)) + maskLink(m[0]);
    last = m.index + m[0].length;
  }
  out += shapes(text.slice(last));
  return maskAssigned(out);
}

/**
 * Text with the value after each name holding a credential word written `HIDDEN` (`ASSIGNED`). A name that
 * holds none is looked past, not over: its value may hold one (`--header=X-Api-Key: …`).
 */
function maskAssigned(text: string): string {
  const re = new RegExp(ASSIGNED.source, "g");
  let out = "";
  let last = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const [, pre = "", name = "", sep = "", value = ""] = m;
    const start = m.index + pre.length + name.length;
    if (credentialWord(name)) {
      out += text.slice(last, start + sep.length) + HIDDEN;
      last = start + sep.length + value.length;
      re.lastIndex = last;
    } else re.lastIndex = start;
  }
  return out + text.slice(last);
}

/** Whether command item `item` is an option written alone whose name holds a credential word (`--token`). */
function takesSecret(item: string): boolean {
  const m = /^-{1,2}([A-Za-z][A-Za-z0-9_.-]*)$/.exec(item.replace(LEAD_GUARDS, ""));
  return m !== null && credentialWord(m[1] as string);
}

/**
 * Command item `item` (after `prev`) with each value FUSHI hides written `HIDDEN`: the value of an option or
 * a `key=value` whose name holds a credential word, whole (a placeholder stays: it is the session's), the
 * item after such an option written alone, and the shapes `maskText` knows. Leading guards stay.
 */
export function maskArg(item: string, prev: string | undefined): string {
  const lead = LEAD_GUARDS.exec(item)?.[0] ?? "";
  const rest = item.slice(lead.length);
  if (prev !== undefined && takesSecret(prev) && !rest.startsWith("-") && !PLACEHOLDER_ONLY.test(rest))
    return `${lead}${HIDDEN}`;
  const m = /^(-{0,2})([A-Za-z][A-Za-z0-9_.-]*)=([\s\S]+)$/.exec(rest);
  if (m && credentialWord(m[2] as string) && !PLACEHOLDER_ONLY.test(m[3] as string))
    return `${lead}${m[1]}${m[2]}=${HIDDEN}`;
  return `${lead}${maskText(rest)}`;
}

/** Whether FUSHI hides any of command item `item` (after `prev`): whole (`hides`) or in part (`maskArg`). */
export function hidesArg(item: string, prev: string | undefined, secrets: readonly string[]): boolean {
  return hides(item, secrets) || maskArg(item, prev) !== item;
}

export interface ToolDefinition {
  /** The tool's entry as YAML. */
  yaml: string;
  /**
   * pack.yaml's fixed environment for the tool's program, as YAML: each `editable` or `visible` value whole
   * (unless FUSHI hides it), every other value hidden.
   */
  programEnv?: string;
  /** Its names by what the session may do with them: set (`editable`), read (`visible`), neither (hidden). */
  programEnvNames?: { editable: string[]; visible: string[]; hidden: string[] };
  /** A classified value FUSHI hid anyway (it holds a secret or looks like a credential): the class looks wrong. */
  warnings: string[];
  /** How many strings were hidden (the program's environment values not counted). */
  hidden: number;
  /** Whether an invisible character was written out as `\u{…}`. */
  writtenOut: boolean;
}

/**
 * Loaded tool `t` as a definition, or why it can't be shown: a key holds a value FUSHI hides (a key can't be
 * replaced by the mark), or the whole is over `DEFINITION_MAX_CHARS`. `secrets`: FUSHI's loaded secret
 * values, read now. `classes`: the owner's classification of the program's fixed environment (pack.yaml
 * `programs.<p>`'s lists); a name it doesn't give is `secret`.
 */
export function toolDefinition(
  t: ToolSpec,
  secrets: readonly string[],
  classes: Readonly<Record<string, EnvClass>> = {},
): ToolDefinition | { refused: string } {
  let hidden = 0;
  let writtenOut = false;
  let keyHidden = false;
  const text = (s: string): string => {
    if (hides(s, secrets)) {
      hidden++;
      return HIDDEN;
    }
    const v = visible(s);
    if (v !== s) writtenOut = true;
    return v;
  };
  /** A command's or a check's items: each whole, or in part (`maskArg`). */
  const argv = (items: readonly string[], first: number): string[] =>
    items.map((x, i) => {
      if (i < first) return text(x);
      if (hides(x, secrets)) {
        hidden++;
        return HIDDEN;
      }
      const m = maskArg(x, items[i - 1]);
      if (m !== x) hidden++;
      return text(m);
    });
  const walk = (v: unknown, at = ""): unknown => {
    if (typeof v === "string") return text(v);
    if (at === "command" && Array.isArray(v)) return argv(v as string[], 1);
    if (at === "check.args" && Array.isArray(v)) return argv(v as string[], 0);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) continue;
        if (hides(k, secrets)) keyHidden = true;
        out[visible(k)] = walk(x, at === "" ? k : `${at}.${k}`);
      }
      return out;
    }
    return v;
  };
  const fields = Object.keys(t).filter((k) => !FUSHID_FIELDS.has(k));
  const ordered: Record<string, unknown> = {};
  for (const k of [
    ...FIELD_ORDER.filter((f) => fields.includes(f)),
    ...fields.filter((f) => !FIELD_ORDER.includes(f)),
  ]) {
    const v = (t as Record<string, unknown>)[k];
    if (v !== undefined) ordered[k] = v;
  }
  const entry = walk(ordered);
  if (keyHidden)
    return {
      refused: `tool \`${t.name}\`'s definition holds a value FUSHI hides where it can't be hidden (a key): FUSHI doesn't show it`,
    };
  const yaml = stringify(entry, { lineWidth: 0 });
  const env = t.programEnv ?? {};
  const names = Object.keys(env);
  const sorted: { editable: string[]; visible: string[]; hidden: string[] } = {
    editable: [],
    visible: [],
    hidden: [],
  };
  const warnings: string[] = [];
  const shown = names.map((n): [string, string] => {
    const c = classes[n] ?? "secret";
    const v = env[n] ?? "";
    if (c === "secret") {
      sorted.hidden.push(n);
      return [visible(n), HIDDEN];
    }
    // The safety net: a value classified to be shown that holds or looks like a secret stays hidden.
    if (hides(v, secrets)) {
      sorted.hidden.push(n);
      warnings.push(
        `pack.yaml classifies \`${visible(n)}\` as ${c}, but its value holds one of FUSHI's secrets or looks like a credential, so FUSHI hides it: the classification looks wrong (the owner fixes it at the terminal)`,
      );
      return [visible(n), HIDDEN];
    }
    sorted[c].push(n);
    return [visible(n), visible(v)];
  });
  const programEnv = names.length > 0 ? stringify(Object.fromEntries(shown), { lineWidth: 0 }) : undefined;
  if (yaml.length + (programEnv?.length ?? 0) > DEFINITION_MAX_CHARS)
    return {
      refused: `tool \`${t.name}\`'s definition is over ${DEFINITION_MAX_CHARS} characters: too long to show here`,
    };
  return {
    yaml,
    ...(programEnv !== undefined ? { programEnv, programEnvNames: sorted } : {}),
    warnings,
    hidden,
    writtenOut,
  };
}

/**
 * Text a program printed, as a session may read it (a pack's self-check's output, owner decision 2026-12-19):
 * each word that holds one of `secrets`, a `SECRET_PIECE`-character piece of one, or looks like a credential
 * (`hides`) written `HIDDEN`; then what `maskArg` hides in a command's items, word by word (an option or key
 * named like a credential, the word after `--token`, hex runs, UUIDs, random-looking base64 and link parts)
 * and across each line (`password: …`); and a line that still holds such a thing across its words (a
 * secret with a space in it, `Bearer …`, a PEM header), whole. Invisible characters are written out.
 */
export function hideText(text: string, secrets: readonly string[]): string {
  return text
    .split("\n")
    .map((line) => {
      let prev: string | undefined;
      const words = line.split(/(\s+)/).map((w, i) => {
        if (i % 2 === 1 || w === "") return w;
        const out = hides(w, secrets) ? HIDDEN : maskArg(w, prev);
        prev = w;
        return out;
      });
      const masked = maskText(words.join(""));
      return visible(hides(masked, secrets) ? HIDDEN : masked);
    })
    .join("\n");
}

/** A Markdown fence `text` can't close: one backtick longer than its longest run, at least three. */
export function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** A character `visible` wrote out, or a JSON-style escape of one, as text. */
const WRITTEN_OUT = /\\u\{[0-9A-Fa-f]{1,6}\}|\\u[0-9A-Fa-f]{4}/;

/**
 * Where a `change` value writes back what a definition shows in place of the owner's text (./draft.ts): the
 * mark `HIDDEN`, or a written-out character (`\u{…}`, `\uXXXX`). Each place by its path under the
 * operation's own (`command.2`), with which it is.
 */
export function copiedPlaces(
  value: unknown,
  at: readonly (string | number)[] = [],
): Array<{ at: string; what: "hidden" | "written-out" }> {
  const one = (s: string, path: readonly (string | number)[]) => {
    const where = path.join(".") || "value";
    return s.includes(HIDDEN)
      ? [{ at: where, what: "hidden" as const }]
      : WRITTEN_OUT.test(s)
        ? [{ at: where, what: "written-out" as const }]
        : [];
  };
  if (typeof value === "string") return one(value, at);
  if (Array.isArray(value)) return value.flatMap((x, i) => copiedPlaces(x, [...at, i]));
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([k, x]) => {
      const key = one(k, [...at, k]);
      return key.length > 0 ? key : copiedPlaces(x, [...at, k]);
    });
  return [];
}
