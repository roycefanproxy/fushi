// The links a pack tool's successful call vouches for (owner decision 2026-12-14, safeguards §2.5): a
// conversation that read outside content keeps a link in its DM replies live only if it is one the
// conversation knows, and a call that exited 0 with an ok outcome adds:
//   - each URL it opened: a `pattern` argument whose whole value is an http(s) URL that went into the argv,
//     written in the exact form a reply keeps it in, on a host the tool's regex fixes (`hostFixed`). The
//     regex bounds what the session could choose and the call's success says the URL led somewhere; a host
//     the regex leaves open would let the session choose a host a CLI that reads only a token never checks;
//   - each link it made, where the tool declares one (`outputLinks`): a text field of its JSON output, an
//     http(s) URL on a host the declared regex takes, in the exact form, and appearing in none of the call's
//     arguments, so a tool can't hand the session's own text back as a link it made.
// Nothing else of an output counts: links in a doc's text or a page are content, never known. Pure.
import { canonicalLink } from "../replychecks/links.ts";
import type { BuiltCall } from "./build.ts";
import { getAll, pathSegments } from "./reduce.ts";
import type { OutputLinksSpec } from "./schema.ts";

/** The most links one call's output adds. */
export const OUTPUT_LINKS_MAX = 10;

/** A path segment at least this long, found in an argument, makes an output link the session's own. */
const ECHO_SEGMENT_MIN = 8;

/** What a host's character may be swapped for when `hostFixed` tries others. */
const HOST_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-.";

/** The links a call vouches for, as `linkKey` gives them. */
export interface CallLinks {
  /** The URLs it opened: its URL arguments. */
  opened: string[];
  /** The links it made: what its output declares (`outputLinks`). */
  created: string[];
}

/**
 * The links a call vouches for: its opened arguments and the links its output declares (`stdout`, the raw
 * output: none when it was cut at the cap). Only for a call that exited 0 with an ok outcome; the caller
 * checks that.
 */
export function callLinks(call: BuiltCall, stdout: string | undefined, truncated: boolean): CallLinks {
  const opened = new Set<string>();
  for (const a of call.opened ?? []) {
    const k = openedLink(a.value, a.regex);
    if (k !== undefined) opened.add(k);
  }
  const created =
    call.outputLinks && stdout !== undefined && !truncated
      ? outputLinks(stdout, call.outputLinks, call.output?.jsonStart === true, call.args)
      : [];
  return { opened: [...opened], created };
}

/**
 * The link an argument's value opened (`regex`, the argument's, matched whole), or undefined: an http(s) URL
 * with no user or password, written as a reply keeps it (`canonicalLink`), on a host `regex` fixes.
 */
export function openedLink(value: string, regex: string): string | undefined {
  const u = parsed(value);
  if (!u) return undefined;
  const k = canonicalLink(value);
  if (k === undefined || !hostFixed(value, u, regex)) return undefined;
  return k;
}

/**
 * Whether `regex` (matched whole, `u`, as an argument's is) fixes the host of `value`, the URL `u`: no other
 * character at any one place in its host and port (`HOST_CHARS`) still matches. A host the regex leaves open
 * (`https://[a-z.]+example\.com/…`, `[a-z]{2,3}\.example\.com`) could carry what the session chose: a CLI that
 * reads only a doc's token from the URL succeeds whatever its host says. A choice the regex lists literally
 * (`(?:eu|us)`) takes two changes and is fixed.
 */
export function hostFixed(value: string, u: URL, regex: string): boolean {
  const start = value.indexOf("//") + 2;
  const host = u.host;
  if (start < 2 || value.slice(start, start + host.length) !== host || host.length > 253) return false;
  const re = new RegExp(`^(?:${regex})$`, "u");
  for (let i = start; i < start + host.length; i++)
    for (const c of HOST_CHARS) {
      if (c === value[i]) continue;
      if (re.test(value.slice(0, i) + c + value.slice(i + 1))) return false;
    }
  return true;
}

/**
 * The links `spec` declares in a call's JSON output (`stdout`, from its first line starting with `{` or `[`
 * when `jsonStart`), as `linkKey` gives them: text values at `spec.path` that are http(s) URLs with no user
 * or password, on a host `spec.host` matches whole, written as a reply keeps them, and appearing in none of
 * `args` (`echoes`). At most OUTPUT_LINKS_MAX.
 */
export function outputLinks(
  stdout: string,
  spec: OutputLinksSpec,
  jsonStart: boolean,
  args: Readonly<Record<string, string | number>>,
): string[] {
  const start = jsonStart ? stdout.search(/^[[{]/m) : 0;
  if (start < 0) return [];
  let root: unknown;
  try {
    root = JSON.parse(start > 0 ? stdout.slice(start) : stdout);
  } catch {
    return [];
  }
  const host = new RegExp(`^(?:${spec.host})$`, "u");
  const inputs = Object.values(args).map((v) => String(v).toLowerCase());
  const out = new Set<string>();
  for (const v of getAll(root as Parameters<typeof getAll>[0], pathSegments(spec.path))) {
    if (out.size >= OUTPUT_LINKS_MAX) break;
    if (typeof v !== "string") continue;
    const u = parsed(v);
    const k = u ? canonicalLink(v) : undefined;
    if (!u || k === undefined || !host.test(u.hostname) || echoes(v, k, u, inputs)) continue;
    out.add(k);
  }
  return [...out];
}

/**
 * Whether an output link holds what the session passed (`inputs`, the call's argument values in lower
 * case): the link as written or as `linkKey` gives it, or a path segment of ECHO_SEGMENT_MIN characters or
 * more (as written or decoded), inside any argument, case aside.
 */
function echoes(link: string, key: string, u: URL, inputs: readonly string[]): boolean {
  const parts = [link, key].map((s) => s.toLowerCase());
  for (const seg of u.pathname.split("/")) {
    if (seg.length < ECHO_SEGMENT_MIN) continue;
    parts.push(seg.toLowerCase());
    try {
      parts.push(decodeURIComponent(seg).toLowerCase());
    } catch {
      // A malformed escape: the segment as written is checked.
    }
  }
  return inputs.some((i) => parts.some((p) => i.includes(p)));
}

/** `text` as an http(s) URL, whole (no space, a scheme first), with no user or password; else undefined. */
function parsed(text: string): URL | undefined {
  if (!/^https?:\/\/[^\s]+$/i.test(text)) return undefined;
  try {
    const u = new URL(text);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username !== "" || u.password !== "")
      return undefined;
    return u;
  } catch {
    return undefined;
  }
}
