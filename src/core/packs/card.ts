// The pack card's parts (./install.ts): a tool's fields line by line, a line diff, policy.yaml's changes
// field by field, and the files a version adds, changes or removes. Every value is shown whole: a long line
// wraps onto `↪ ` continuation lines, never cut. A long string pack.yaml changes is shown by its changed part,
// every changed character with the unchanged text around it (`leafDiff`). Pure.
import { isDeepStrictEqual } from "node:util";
import type { ToolSpec } from "../manifests/schema.ts";
import type { PolicyFile } from "./policy.ts";

/** The longest line the card shows; a longer one wraps. */
export const PACK_LINE_MAX = 400;

export { cutAt, invisibleIn, visible, visibleName } from "./visible.ts";

/** The option names that pick whose identity or which account a program acts as. */
export const IDENTITY_NAMES: readonly string[] = [
  "profile",
  "as",
  "user",
  "account",
  "identity",
  "role",
  "context",
  "tenant",
  "login",
];

/** Flags in a command that pick whose identity or which account the program acts as. */
export const IDENTITY_FLAG = new RegExp(`^--?(?:${IDENTITY_NAMES.join("|")})(?:=|$)`, "i");

/** A line as the card shows it: whole, wrapped at a space (or hard) onto `↪ ` lines past `width`. */
export function wrap(line: string, width = PACK_LINE_MAX): string[] {
  if (line.length <= width) return [line];
  const out: string[] = [];
  let rest = line;
  for (let first = true; rest.length > 0; first = false) {
    const room = first ? width : width - 2;
    if (rest.length <= room) {
      out.push(first ? rest : `↪ ${rest}`);
      break;
    }
    let cut = rest.lastIndexOf(" ", room);
    if (cut < room / 2) cut = room;
    // Never between the halves of a surrogate pair.
    const c = rest.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
    out.push(first ? rest.slice(0, cut) : `↪ ${rest.slice(0, cut)}`);
    rest = rest.slice(cut);
  }
  return out;
}

/** The identity flags in a command (an `{if:}` guard looked through), each with its value. */
export function identityFlags(command: readonly string[]): string[] {
  const out: string[] = [];
  for (const [i, raw] of command.entries()) {
    const a = raw.replace(/^(?:\{if:[^}]*\})+/, "");
    if (!IDENTITY_FLAG.test(a)) continue;
    out.push(a.includes("=") ? raw : `${raw} ${command[i + 1] ?? ""}`.trim());
  }
  return out;
}

/**
 * A tool's fields as the card shows them, one per line, each whole: its description line by line, each
 * argument's spec, each command item, hosts, who can use it, writable folders, the identity flags in its
 * command, data class, environment, role, passthrough, risky, retry, error tokens, the arguments and output
 * links it vouches for, its check, every other field, and its taint setting.
 */
export function toolLines(t: ToolSpec, taint: string | undefined): string[] {
  const {
    name: _name,
    description,
    args,
    command,
    hosts,
    profiles,
    writable,
    dataClass,
    env,
    programEnv,
    role,
    passthrough,
    risky,
    retry,
    errorTokens,
    keychain,
    credentials,
    check,
    outputLinks,
    packHash: _packHash,
    ...other
  } = t;
  const identity = identityFlags(command);
  const lines = [
    ...description.split(/\r?\n/).map((l) => `description: ${l}`),
    ...(Object.keys(args).length === 0
      ? ["args: none"]
      : Object.entries(args).map(([k, v]) => `arg ${k}: ${JSON.stringify(v)}`)),
    ...Object.entries(args).flatMap(([k, v]) =>
      v.type === "pattern" && v.knownLink === true
        ? [`knownLink ${k}: a successful call vouches for this argument's URL: replies keep it clickable`]
        : [],
    ),
    ...command.map((c) => `command: ${c}`),
    `hosts: ${hosts.length > 0 ? hosts.join(", ") : "none"}`,
    `profiles: ${profiles.join(", ")}`,
    `writable: ${(writable ?? []).length > 0 ? (writable ?? []).join(", ") : "none"}`,
    ...(keychain ? ["keychain: yes (it reaches the login Keychain, where FUSHI's own Claude login is)"] : []),
    ...(credentials
      ? [`credentials: ${credentials.join(", ")} (it reads these, which no other tool may)`]
      : []),
    `identity: ${identity.length > 0 ? identity.join(" ") : "none in its command"}`,
    `dataClass: ${dataClass}`,
    `env: ${env.length > 0 ? env.join(", ") : "none"}`,
    `program env: ${programEnvNames(programEnv) ?? "none"}`,
    ...(role ? [`role: ${role}`] : []),
    ...(passthrough ? [`passthrough: ${JSON.stringify(passthrough)}`] : []),
    ...(risky ? ["risky: yes (each call asks you)"] : []),
    ...(retry
      ? [
          `retry: runs again on its own up to ${retry.attempts} times when a failure names ${retry.on.join(", ")}; first wait ` +
            `${retry.firstWaitSeconds[0]}-${retry.firstWaitSeconds[1]} s, then ×${retry.factor}; within ${t.timeoutMs} ms`,
        ]
      : []),
    ...(errorTokens
      ? [
          `errorTokens: ${errorTokens.tokens.join(", ")} (whole words, in ${errorTokens.from === "stderr" ? "stderr" : errorTokens.from.join(", ")} of a failure)`,
        ]
      : []),
    ...(outputLinks
      ? [
          `outputLinks: ${outputLinks.path} on a host matching ${outputLinks.host} (after a successful call, that link stays clickable in replies of a conversation that read outside content)`,
        ]
      : []),
    ...(check
      ? [
          `check: ${[command[0] ?? "", ...check.args].join(" ")} (FUSHI runs it in this tool's sandbox at load, after its program changes and to diagnose a failure; it must only read; exit ${check.okExitCodes.join(" or ")} within ${check.timeoutMs} ms means it works)`,
        ]
      : []),
    `other: ${JSON.stringify(other)}`,
    `taint: ${taint ?? "by its data class"}`,
  ];
  return lines.flatMap((l) => wrap(l));
}

/**
 * A tool's fixed program environment by name: the values are pack.yaml's (`programs.<program>.env`), shown
 * once where they change, under pack.yaml (the manifest hash covers them on each tool).
 */
export function programEnvNames(env: Readonly<Record<string, string>> | undefined): string | undefined {
  const k = Object.keys(env ?? {});
  return k.length > 0 ? `${k.join(", ")} (values under pack.yaml)` : undefined;
}

/**
 * Two values' differences, leaf by leaf (objects by key, arrays and scalars whole): `+ path: v`, `- path:
 * v`, `~ path: a → b`, each line wrapped whole.
 */
export function leafDiff(prefix: string, a: unknown, b: unknown): string[] {
  const out: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const walk = (path: string, x: unknown, y: unknown) => {
    if (isDeepStrictEqual(x, y)) return;
    if (isObj(x) && isObj(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort())
        walk(`${path}.${k}`, x[k], y[k]);
      return;
    }
    if (x === undefined) out.push(...wrap(`+ ${path}: ${JSON.stringify(y)}`));
    else if (y === undefined) out.push(...wrap(`- ${path}: ${JSON.stringify(x)}`));
    else if (typeof x === "string" && typeof y === "string" && x.length + y.length > LEAF_WHOLE_MAX)
      out.push(...changedPart(path, x, y));
    else out.push(...wrap(`~ ${path}: ${JSON.stringify(x)} → ${JSON.stringify(y)}`));
  };
  walk(prefix, a, b);
  return out;
}

/** A changed string longer than this, its old and new values together, is shown by its changed part. */
export const LEAF_WHOLE_MAX = 400;
/** The unchanged text shown on each side of a long string's changed part, at most. */
export const LEAF_CONTEXT = 60;

/**
 * A long string's change by its changed part (2026-12-18: a 4,300-character command policy in one pack.yaml
 * value, two rules added, written whole before and after made the card too long to show): the text between
 * the longest common start and end, as it was and as it is, with up to LEAF_CONTEXT unchanged characters on
 * each side. Every changed character is shown; only unchanged text is left out, and the line says so.
 */
function changedPart(path: string, x: string, y: string): string[] {
  const most = Math.min(x.length, y.length);
  let start = 0;
  while (start < most && x[start] === y[start]) start++;
  let end = 0;
  while (end < most - start && x[x.length - 1 - end] === y[y.length - 1 - end]) end++;
  // Never between the halves of a surrogate pair.
  const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
  const low = (c: number) => c >= 0xdc00 && c <= 0xdfff;
  if (start > 0 && high(x.charCodeAt(start - 1))) start--;
  if (end > 0 && low(x.charCodeAt(x.length - end))) end--;
  let from = Math.max(0, start - LEAF_CONTEXT);
  if (from > 0 && low(x.charCodeAt(from))) from--;
  let to = Math.min(x.length, x.length - end + LEAF_CONTEXT);
  if (to < x.length && low(x.charCodeAt(to))) to++;
  const J = (s: string) => JSON.stringify(s);
  return [
    `~ ${path}: ${x.length} → ${y.length} characters, changed only from character ${start + 1}; the unchanged text around it:`,
    `    before: ${from > 0 ? "…" : ""}${J(x.slice(from, start))}`,
    `    was:    ${J(x.slice(start, x.length - end))}`,
    `    now:    ${J(y.slice(start, y.length - end))}`,
    `    after:  ${J(x.slice(x.length - end, to))}${to < x.length ? "…" : ""}`,
  ].flatMap((l) => wrap(l));
}

type Op = { op: " " | "-" | "+"; text: string; at: number };

/**
 * How an argument's new spec accepts more than its old one: a new argument, a type change, a changed
 * pattern, a bigger length or range, more enum values, newlines allowed, changed functions. Empty: no
 * looser.
 */
export function argLoosening(a: unknown, b: unknown): string[] {
  if (a === undefined) return ["new"];
  const A = a as Record<string, unknown>;
  const B = b as Record<string, unknown>;
  if (A.type !== B.type) return [`type ${String(A.type)} → ${String(B.type)}`];
  const out: string[] = [];
  for (const k of ["regex", "pattern", "patternOf"])
    if (B[k] !== undefined && B[k] !== A[k])
      out.push(`${k} ${JSON.stringify(A[k])} → ${JSON.stringify(B[k])}`);
  for (const k of ["maxLen", "max"])
    if (typeof B[k] === "number" && !(typeof A[k] === "number" && B[k] <= A[k]))
      out.push(`${k} ${String(A[k])} → ${String(B[k])}`);
    else if (typeof B[k] === "string" && B[k] !== A[k]) out.push(`${k} ${String(A[k])} → ${String(B[k])}`);
  if (typeof B.min === "number" && typeof A.min === "number" && B.min < A.min)
    out.push(`min ${A.min} → ${B.min}`);
  if (Array.isArray(B.values)) {
    const more = B.values.filter((v) => !(Array.isArray(A.values) && A.values.includes(v)));
    if (more.length > 0) out.push(`values + ${more.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  if (A.noNewlines === true && B.noNewlines === false) out.push("newlines allowed");
  if (A.noFileRef === true && B.noFileRef !== true) out.push("may start with @ or be - (noFileRef dropped)");
  if (B.functions !== undefined && !isDeepStrictEqual(A.functions, B.functions))
    out.push("functions changed");
  return out;
}

/** The most cells (the two middles' line counts multiplied) `editScript`'s LCS table takes. */
export const EDIT_TABLE_MAX = 4_000_000;

/**
 * The most removed and added lines, together, `editScript` looks for past the table's size (`shortestEdit`):
 * its trace grows with the square of the number it finds, to about 32 MB at this one.
 */
export const EDIT_SEARCH_MAX = 4_000;

/**
 * The edit script from `a` to `b`: common lines kept, the rest removed or added. Between the common head and
 * tail, an LCS table's; past `EDIT_TABLE_MAX` cells (a file of a few thousand lines changed at both ends,
 * such as a YAML file the writer re-folds), Myers' shortest edit script, which keeps as many lines; past
 * `EDIT_SEARCH_MAX` changed lines too, the middle is all removed, then all added. `at` is the 1-based line in
 * `b` (in `a`, for a removed line).
 */
export function editScript(a: readonly string[], b: readonly string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf])
    suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const out: Op[] = [];
  for (let k = 0; k < pre; k++) out.push({ op: " ", text: a[k] as string, at: k + 1 });
  const n = am.length;
  const m = bm.length;
  let i = 0;
  let j = 0;
  const found = n * m > EDIT_TABLE_MAX ? shortestEdit(am, bm, EDIT_SEARCH_MAX) : undefined;
  // A card must never show a changed line as kept: the script is used only when it walks both middles
  // exactly and every line it keeps is the same in both; otherwise the middle is shown whole below.
  const search = found !== undefined && keepsOnlyEqual(found, am, bm) ? found : undefined;
  if (search)
    for (const op of search) {
      if (op === "-") out.push({ op, text: am[i] as string, at: pre + ++i });
      else {
        // A kept line is the same in both.
        out.push({ op, text: bm[j] as string, at: pre + ++j });
        if (op === " ") i++;
      }
    }
  else if (n * m <= EDIT_TABLE_MAX) {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let x = n - 1; x >= 0; x--)
      for (let y = m - 1; y >= 0; y--)
        dp[x * w + y] =
          am[x] === bm[y]
            ? (dp[(x + 1) * w + y + 1] as number) + 1
            : Math.max(dp[(x + 1) * w + y] as number, dp[x * w + y + 1] as number);
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        out.push({ op: " ", text: am[i] as string, at: pre + j + 1 });
        i++;
        j++;
      } else if ((dp[(i + 1) * w + j] as number) >= (dp[i * w + j + 1] as number)) {
        out.push({ op: "-", text: am[i] as string, at: pre + i + 1 });
        i++;
      } else {
        out.push({ op: "+", text: bm[j] as string, at: pre + j + 1 });
        j++;
      }
    }
  }
  for (; i < n; i++) out.push({ op: "-", text: am[i] as string, at: pre + i + 1 });
  for (; j < m; j++) out.push({ op: "+", text: bm[j] as string, at: pre + j + 1 });
  for (let k = suf; k > 0; k--) out.push({ op: " ", text: a[a.length - k] as string, at: b.length - k + 1 });
  return out;
}

/** Whether `ops` walks all of `a` and `b`, in order, and keeps only lines that are the same in both. */
export function keepsOnlyEqual(
  ops: ReadonlyArray<Op["op"]>,
  a: readonly string[],
  b: readonly string[],
): boolean {
  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op === " ") {
      if (i >= a.length || j >= b.length || a[i] !== b[j]) return false;
      i++;
      j++;
    } else if (op === "-") {
      if (i >= a.length) return false;
      i++;
    } else {
      if (j >= b.length) return false;
      j++;
    }
  }
  return i === a.length && j === b.length;
}

/**
 * Myers' shortest edit script from `a` to `b` (Myers 1986, "An O(ND) difference algorithm"): each line's op
 * in order, as many lines kept as an LCS keeps, each run of changes its removed lines first. Undefined past
 * `most` removed and added lines: the search takes time and memory with their number, not the files' sizes.
 */
export function shortestEdit(
  a: readonly string[],
  b: readonly string[],
  most: number,
): Array<Op["op"]> | undefined {
  const n = a.length;
  const m = b.length;
  // Every script removes or adds at least the difference in length.
  if (Math.abs(n - m) > most) return undefined;
  // Round d's furthest x on each diagonal k = x − y (k = −d, −d+2, …, d, at index (k + d) / 2); −1: none.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(most, n + m) && found < 0; d++) {
    const v = new Int32Array(d + 1).fill(-1);
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : (stepOf(trace[d - 1] as Int32Array, d, k, n, m)?.x ?? -1);
      if (x < 0) continue;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[(k + d) >> 1] = x;
      if (x === n && y === m) found = d;
    }
    trace.push(v);
  }
  if (found < 0) return undefined;
  // Back from the end: each round's change, after the lines its diagonal keeps.
  const back: Array<Op["op"]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const k = x - y;
    const s = stepOf(trace[d - 1] as Int32Array, d, k, n, m) as { from: number; x: number };
    for (; x > s.x; x--, y--) back.push(" ");
    back.push(s.from === k - 1 ? "-" : "+");
    x = (trace[d - 1] as Int32Array)[(s.from + d - 1) >> 1] as number;
    y = x - s.from;
  }
  for (; x > 0; x--) back.push(" ");
  const ops = back.reverse();
  // Each run of changes: its removed lines, then its added ones.
  for (let s = 0; s < ops.length; ) {
    if (ops[s] === " ") {
      s++;
      continue;
    }
    let e = s;
    while (e < ops.length && ops[e] !== " ") e++;
    const minus = ops.slice(s, e).filter((o) => o === "-").length;
    ops.fill("-", s, s + minus).fill("+", s + minus, e);
    s = e;
  }
  return ops;
}

/**
 * Where round d of `shortestEdit` starts on diagonal k, from round d−1's furthest points `prev`: down from
 * diagonal k+1 (a line added) or right from k−1 (a line removed), whichever reaches further inside the
 * `n` by `m` grid; undefined when neither does. `x` is the start's x, before the lines it keeps.
 */
function stepOf(
  prev: Int32Array,
  d: number,
  k: number,
  n: number,
  m: number,
): { from: number; x: number } | undefined {
  const at = (kk: number) => (kk >= 1 - d && kk <= d - 1 ? (prev[(kk + d - 1) >> 1] as number) : -1);
  const down = at(k + 1);
  const right = at(k - 1);
  const dx = down >= 0 && down - k <= m ? down : -1;
  const rx = right >= 0 && right + 1 <= n ? right + 1 : -1;
  if (dx < 0 && rx < 0) return undefined;
  return rx > dx ? { from: k - 1, x: rx } : { from: k + 1, x: dx };
}

/**
 * Changed lines only, `- old` / `+ new`, each whole (a tool's fields before and after): within each run of
 * changes, a removed line is followed by the added line of the same field, when there is one.
 */
export function changedLines(before: readonly string[], after: readonly string[]): string[] {
  const out: string[] = [];
  const label = (t: string) => t.slice(0, Math.max(0, t.indexOf(":")));
  let run: Op[] = [];
  const flush = () => {
    const minus = run.filter((o) => o.op === "-");
    const plus = run.filter((o) => o.op === "+");
    const used = new Set<number>();
    for (const m of minus) {
      out.push(`- ${m.text}`);
      const k = plus.findIndex((x, i) => !used.has(i) && label(x.text) === label(m.text));
      if (k >= 0) {
        used.add(k);
        out.push(`+ ${(plus[k] as Op).text}`);
      }
    }
    plus.forEach((x, i) => {
      if (!used.has(i)) out.push(`+ ${x.text}`);
    });
    run = [];
  };
  for (const o of editScript(before, after)) {
    if (o.op === " ") flush();
    else run.push(o);
  }
  flush();
  return out;
}

/**
 * A text file's changes: `@@ line N` before each run of changes, `-`/`+` lines wrapped whole; the counts.
 * Trailing whitespace never counts as a change; with `loose` (markdown), no whitespace does: runs of it
 * compare as one space, and blank lines are left out, so a reflowed or re-indented file shows only what
 * its words change.
 */
export function textDiff(
  a: string | undefined,
  b: string | undefined,
  o: { loose?: boolean } = {},
): { lines: string[]; plus: number; minus: number } {
  const keyed = (t: string | undefined) => {
    const out = { keys: [] as string[], text: [] as string[], line: [] as number[] };
    if (t === undefined || t === "") return out;
    const ls = t.split(/\r?\n/);
    if (ls.at(-1) === "") ls.pop();
    ls.forEach((l, i) => {
      const k = o.loose ? l.replace(/\s+/g, " ").trim() : l.trimEnd();
      if (o.loose && k === "") return;
      out.keys.push(k);
      out.text.push(l);
      out.line.push(i + 1);
    });
    return out;
  };
  const A = keyed(a);
  const B = keyed(b);
  const lines: string[] = [];
  let plus = 0;
  let minus = 0;
  let inRun = false;
  for (const op of editScript(A.keys, B.keys)) {
    if (op.op === " ") {
      inRun = false;
      continue;
    }
    const side = op.op === "-" ? A : B;
    if (!inRun) lines.push(`@@ line ${side.line[op.at - 1]}`);
    inRun = true;
    if (op.op === "+") plus++;
    else minus++;
    lines.push(...wrap(`${op.op}${side.text[op.at - 1]}`));
  }
  return { lines, plus, minus };
}

/** A size in the owner's units. */
export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A file's text when it is UTF-8 text (no NUL, decodes cleanly), else undefined. */
export function textOf(b: Buffer | undefined): string | undefined {
  if (b === undefined) return undefined;
  if (b.includes(0)) return undefined;
  const t = b.toString("utf8");
  return Buffer.from(t, "utf8").equals(b) ? t : undefined;
}

/** policy.yaml's changes, entry by entry, with the warnings: what narrows the checks or widens sharing. */
export function policyChanges(
  a: PolicyFile | undefined,
  b: PolicyFile | undefined,
): { lines: string[]; widens: string[]; warns: string[] } {
  const lines: string[] = [];
  const widens: string[] = [];
  const warns: string[] = [];
  const named = <T extends { name: string }>(key: string, xa: readonly T[], xb: readonly T[]) => {
    const A = new Map(xa.map((x) => [x.name, x]));
    const B = new Map(xb.map((x) => [x.name, x]));
    const out = { removed: [] as T[], changed: [] as Array<[T, T]>, added: [] as T[] };
    const body = (x: T) => {
      const { name: _n, ...rest } = x;
      return JSON.stringify(rest);
    };
    for (const [n, x] of B) {
      const was = A.get(n);
      if (was === undefined) {
        lines.push(...wrap(`+ ${key} ${JSON.stringify(n)}: ${body(x)}`));
        out.added.push(x);
      } else if (!isDeepStrictEqual(was, x)) {
        lines.push(...wrap(`- ${key} ${JSON.stringify(n)}: ${body(was)}`));
        lines.push(...wrap(`+ ${key} ${JSON.stringify(n)}: ${body(x)}`));
        out.changed.push([was, x]);
      }
    }
    for (const [n, x] of A)
      if (!B.has(n)) {
        lines.push(...wrap(`- ${key} ${JSON.stringify(n)}: ${body(x)}`));
        out.removed.push(x);
      }
    return out;
  };
  named("id_patterns", a?.id_patterns ?? [], b?.id_patterns ?? []);
  const persons = named("person_patterns", a?.person_patterns ?? [], b?.person_patterns ?? []);
  const narrowed = [...persons.removed, ...persons.changed.map(([x]) => x)].map((x) =>
    JSON.stringify(x.name),
  );
  if (narrowed.length > 0)
    warns.push(
      `policy.yaml drops or changes person pattern${narrowed.length > 1 ? "s" : ""} ${narrowed.join(", ")}: the reply checks and the docs' checks may catch fewer person identifiers.`,
    );
  const sources = named("alert_sources", a?.alert_sources ?? [], b?.alert_sources ?? []);
  for (const [was, now] of sources.changed) {
    const dropped = was.person_fields.filter((f) => !now.person_fields.includes(f));
    if (dropped.length > 0)
      warns.push(
        `policy.yaml: alert source ${JSON.stringify(now.name)} no longer treats ${dropped.map((f) => JSON.stringify(f)).join(", ")} as people's fields.`,
      );
  }
  const rooms = (p: PolicyFile | undefined) => (p?.incident_rooms ?? []).map((r) => JSON.stringify(r));
  const ra = rooms(a);
  const rb = rooms(b);
  for (const r of rb)
    if (!ra.includes(r)) {
      lines.push(...wrap(`+ incident_rooms: ${r}`));
      widens.push(`policy.yaml: groups whose names match ${r} count as incident rooms.`);
    }
  for (const r of ra) if (!rb.includes(r)) lines.push(...wrap(`- incident_rooms: ${r}`));
  return { lines, widens, warns };
}
