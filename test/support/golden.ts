// Golden files (test/golden/): outputs pinned as they are on `main`, so a refactor can show it changed no
// behaviour. A golden test renders its output, normalises everything that differs by machine or run (the
// temp, home and repo paths, the user name, Node's path, ports, times, session IDs), sorts what has no
// meaningful order, and compares it with the file. `UPDATE_GOLDEN=1` (`pnpm golden:update`) writes the files
// instead; a PR whose diff touches test/golden/ needs the `golden-update` label (tools/golden-guard.sh).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GOLDEN_DIR = fileURLToPath(new URL("../golden", import.meta.url));
export const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === "1";
/** This checkout (the bundled packs live in it). */
export const SOURCE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/**
 * Compares `actual` with the golden file `name` (relative to test/golden/), or writes it under
 * `UPDATE_GOLDEN=1`. A missing file fails: goldens are made on purpose, never on a first run.
 */
export function assertGolden(name: string, actual: string): void {
  const file = join(GOLDEN_DIR, name);
  const text = actual.endsWith("\n") ? actual : `${actual}\n`;
  if (UPDATE_GOLDEN) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return;
  }
  assert.ok(existsSync(file), `no golden file test/golden/${name}: make it with pnpm golden:update`);
  assert.equal(
    text,
    readFileSync(file, "utf8"),
    `test/golden/${name} differs. If the change is deliberate, run pnpm golden:update and label the PR golden-update.`,
  );
}

/**
 * Puts this test file's temp folders under `/tmp` (call it first, at the top of a golden test file). Where a
 * temp folder sits changes some outputs: a restricted coding session's file-tool rules leave out a read deny
 * (`/private/var/folders`) that one of its own places sits inside, so a golden made in macOS's
 * `/var/folders/…` would differ from one made on Linux. Under `/tmp` both machines spell the same paths (the
 * `/private/tmp` twin is added on both). `$TMPDIR` already under `/tmp` (Linux's `pnpm test:files`, a coding
 * session's own temp folder) is kept; otherwise a folder made here is removed at exit.
 */
export function tempUnderTmp(): void {
  if (/^(\/private)?\/tmp(\/|$)/.test(realpathSync(tmpdir()))) return;
  const root = realpathSync(mkdtempSync("/tmp/fushi-golden-"));
  process.env.TMPDIR = root;
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
}

/** A JSON golden: two-space indented, keys in the order given. */
export const goldenJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The first 16 hex digits of a text's SHA-256: a long text's identity in a golden. */
export const shortHash = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

/** macOS's top-level links (src/core/sessions/fspaths.ts): a path under one has a `/private` twin. */
const ALIASED = /^\/(tmp|var|etc)(\/|$)/;

/**
 * Replaces machine- and run-specific strings with placeholders. Paths are added with their `/private`
 * twin (macOS spells a temp folder both ways; Linux gets the twin from the alias rule only), longest first,
 * so `<root>/home` wins over `<root>`.
 */
export class Normaliser {
  readonly #subs: Array<[string, string]> = [];
  readonly #segments: Array<[RegExp, string]> = [];

  constructor() {
    this.path(process.execPath, "<node>");
    this.path(SOURCE_ROOT, "<src>");
    this.path(homedir(), "<user-home>");
    const user = userInfo().username;
    if (user) this.segment(user, "<user>");
  }

  /** `value`, its real path's spelling and its `/private` twin, as `placeholder`. */
  path(value: string, placeholder: string): this {
    const forms = new Set([value]);
    if (ALIASED.test(value)) forms.add(`/private${value}`);
    if (/^\/private\/(tmp|var|etc)(\/|$)/.test(value)) {
      const bare = value.slice("/private".length);
      forms.add(`/private${bare}`);
      forms.add(bare);
    }
    // Each form as a profile's regex spells it too (`\.` for a dot): a write scope's `.git` deny.
    for (const f of [...forms]) forms.add(f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    for (const f of forms) this.#subs.push([f, placeholder]);
    this.#subs.sort((a, b) => b[0].length - a[0].length);
    return this;
  }

  /** `value` as a whole path segment (a session ID in `sessions/<id>/tmp`), as `placeholder`. */
  segment(value: string, placeholder: string): this {
    const re = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.#segments.push([new RegExp(`(?<=/)${re}(?=/|$|"|\\*)`, "g"), placeholder]);
    return this;
  }

  text(s: string): string {
    let out = s;
    for (const [from, to] of this.#subs) out = out.split(from).join(to);
    for (const [re, to] of this.#segments) out = out.replace(re, to);
    return out
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
      .replace(/(localhost|127\.0\.0\.1):\d+/g, "$1:<port>");
  }
}

/**
 * Kerberos ticket caches in the machine's own `/tmp` (src/core/sessions/profiles.ts `secretReadDenies` lists
 * the ones that exist): they vary by machine, so goldens leave them out.
 */
export const MACHINE_KRB5 = /^(\/private)?\/tmp\/krb5cc/;

/**
 * A Seatbelt profile, one rule per line; a rule with several filters gets one filter per line, normalised,
 * de-duplicated and sorted (filters in one rule are alternatives: their order means nothing; the rules'
 * order is the policy, kept). The machine's Kerberos caches are left out.
 */
export function sbplGolden(profile: string, n: Normaliser): string {
  const filter = /\((?:subpath|literal|regex|remote ip) #?"(?:[^"\\]|\\.)*"\)/g;
  return n
    .text(profile)
    .split("\n")
    .map((line) => {
      const m = /^\((allow|deny) ((?:[^\s()]+ )*[^\s()]+) (\(.+)\)$/.exec(line);
      if (!m) return line;
      // A deny's message (src/core/manifests/sandbox.ts `denyTag`) stays last, after the sorted filters.
      const tagged = /^(.*) (\(with message "[^"]*"\))$/.exec(m[3] as string);
      const rest = tagged ? (tagged[1] as string) : (m[3] as string);
      const filters = [...rest.matchAll(filter)].map((x) => x[0]);
      if (filters.join(" ") !== rest || filters.length < 2) return line;
      const kept = [...new Set(filters)].filter((f) => !/"(\/private)?\/tmp\/krb5cc/.test(f)).sort();
      return `(${m[1]} ${m[2]}\n${[...kept, ...(tagged ? [tagged[2] as string] : [])].map((f) => `  ${f}`).join("\n")})`;
    })
    .join("\n");
}
