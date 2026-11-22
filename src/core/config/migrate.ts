// `fushi config migrate` (genericity plan §5.1, PR 14): rewrites the persona's `config.yaml` and `acl.yaml`
// in place to the current shape. It adds `schemaVersion: 1` and moves the old key names the loader still
// reads to their new ones (`sessions.companyHosts` → `sessions.internalHosts`, `research.companyDomains` →
// `company.domains`). Only the persona's files: a pack's own old names (`war_rooms`, `mr_*` roles) are the
// pack author's to change. Comments and order are kept: a key is renamed and `schemaVersion` inserted as
// text at the node's place, and only a move between two maps goes through the YAML document. The result
// must mean what the file meant (compared parsed, old names folded in as the loader folds them), or nothing
// is written. Each written file gets a timestamped backup beside it first. Idempotent: a file already in the
// current shape is left alone, with no backup. Refused while an upgrade is on trial (see `upgradeGuard`).
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type Document,
  isMap,
  isScalar,
  isSeq,
  type Pair,
  parseDocument,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";
import { linkTarget, listStates } from "../upgrade/files.ts";
import { PersonaConfig } from "./schema.ts";
import { ACL_FILE, CONFIG_FILE, type VersionedFile, versionProblem } from "./version.ts";
import { writeFileAtomic } from "./write.ts";

/** A file `fushi config migrate` looks at, and what it would do or did. */
export interface FilePlan {
  file: string;
  /** `config.yaml` or `acl.yaml`. */
  name: string;
  /**
   * `missing` (nothing to do), `current` (already the current shape), `changes` (`after` differs), or
   * `refused` (`refusal` says why; nothing is written for any file then).
   */
  state: "missing" | "current" | "changes" | "refused";
  /** What changes, in the owner's words ("add `schemaVersion: 1`"). */
  changes: string[];
  before?: string;
  after?: string;
  refusal?: string;
}

/** What one migration step did to the text: undefined when it had nothing to do. */
type Step = (text: string) => { text: string; change: string } | undefined;

const FORMAT = { flowCollectionPadding: false, lineWidth: 0 } as const;

function parse(text: string): Document {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new MigrateRefused(`it isn't valid YAML: ${doc.errors[0]?.message}`);
  if (doc.contents !== null && !isMap(doc.contents)) throw new MigrateRefused("it isn't a mapping");
  return doc;
}

class MigrateRefused extends Error {}

const keyIs = (p: Pair, name: string): boolean => isScalar(p.key) && p.key.value === name;

function pairOf(map: unknown, name: string): { index: number; pair: Pair } | undefined {
  if (!isMap(map)) return undefined;
  const index = map.items.findIndex((p) => keyIs(p, name));
  return index < 0 ? undefined : { index, pair: map.items[index] as Pair };
}

/** `schemaVersion: 1`, as its own line before the file's first key (after any comment above it). */
const addSchemaVersion: Step = (text) => {
  const doc = parse(text);
  const root = doc.contents as YAMLMap | null;
  if (root && pairOf(root, "schemaVersion")) return undefined;
  const change = "add `schemaVersion: 1`";
  const first = root?.items[0];
  if (!root || !first) {
    const body = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    return { text: `${body.replace(/^\s*\{\s*\}\s*$/, "")}schemaVersion: 1\n`, change };
  }
  const start = isScalar(first.key) ? first.key.range?.[0] : undefined;
  if (!root.flow && start !== undefined) {
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const indent = text.slice(lineStart, start);
    if (/^[ ]*$/.test(indent))
      return {
        text: `${text.slice(0, lineStart)}${indent}schemaVersion: 1\n${text.slice(lineStart)}`,
        change,
      };
  }
  root.items.unshift(doc.createPair("schemaVersion", 1));
  return { text: doc.toString(FORMAT), change };
};

/**
 * `text` with `schemaVersion: 1` added as migrate adds it (its own line before the first key), or as it was
 * when it has one; `fushi init` uses it for a file it keeps but edits. Throws on a file that isn't a YAML
 * mapping.
 */
export function withSchemaVersion(text: string): string {
  return addSchemaVersion(text)?.text ?? text;
}

/**
 * `<parent>.<old>` → `<parent>.<now>`, both lists of strings read together by the loader (the new one's
 * entries first, each once). With only the old key, its key is renamed in the text, so its value, comments
 * and place stay exactly. With both, the old one's entries the new one lacks are added to it, in order and
 * with their comments, and the old key goes.
 */
function renameListKey(parent: string, old: string, now: string): Step {
  return (text) => {
    const doc = parse(text);
    const map = doc.get(parent, true);
    const was = pairOf(map, old);
    if (!was) return undefined;
    const change = `rename \`${parent}.${old}\` to \`${parent}.${now}\``;
    const target = pairOf(map, now);
    const key = was.pair.key;
    if (!target && isScalar(key) && key.range) {
      const [start, end] = key.range;
      return { text: `${text.slice(0, start)}${now}${text.slice(end)}`, change };
    }
    if (!target) throw new MigrateRefused(`\`${parent}.${old}\` has a key it can't rename`);
    mergeInto(target.pair, was.pair);
    (map as YAMLMap).items.splice(was.index, 1);
    return { text: doc.toString(FORMAT), change: `${change} (merged into the one already there)` };
  };
}

/** The old pair's list entries that `into` lacks, appended to it with their comments; its key's comment too. */
function mergeInto(into: Pair, from: Pair): void {
  if (!isSeq(into.value) || !isSeq(from.value))
    throw new MigrateRefused(`\`${String((into.key as { value?: unknown }).value)}\` isn't a list`);
  const target = into.value as YAMLSeq;
  const source = from.value as YAMLSeq;
  const have = new Set(target.items.map((i) => (isScalar(i) ? i.value : i)));
  let moved = false;
  for (const item of source.items) {
    const v = isScalar(item) ? item.value : item;
    if (have.has(v)) continue;
    have.add(v);
    target.items.push(item);
    moved = true;
  }
  // Entries from a block list keep their own lines (and comments): the list they join becomes one too.
  if (moved && !source.flow) target.flow = false;
  const note = isScalar(from.key) ? from.key.commentBefore : undefined;
  if (note && isScalar(into.key))
    into.key.commentBefore = into.key.commentBefore ? `${into.key.commentBefore}\n${note}` : note;
}

/**
 * `research.companyDomains` → `company.domains`: added to `company.domains` (made after `research` when the
 * file has no `company`), each domain once, and removed from `research` (and `research` with it when that
 * was all it held).
 */
const moveCompanyDomains: Step = (text) => {
  const doc = parse(text);
  const root = doc.contents as YAMLMap | null;
  const research = root ? pairOf(root, "research") : undefined;
  const was = research ? pairOf(research.pair.value, "companyDomains") : undefined;
  if (!root || !research || !was) return undefined;
  const researchMap = research.pair.value as YAMLMap;
  const company = pairOf(root, "company");
  const domains = company ? pairOf(company.pair.value, "domains") : undefined;
  if (domains) mergeInto(domains.pair, was.pair);
  else {
    const entry = doc.createPair("domains", null);
    entry.value = was.pair.value as typeof entry.value;
    const note = isScalar(was.pair.key) ? was.pair.key.commentBefore : undefined;
    if (note && isScalar(entry.key)) entry.key.commentBefore = note;
    if (company) {
      const map = company.pair.value;
      if (!isMap(map)) throw new MigrateRefused("`company` isn't a mapping");
      // `company: {}` grows into a block of its own.
      if (map.items.length === 0) map.flow = false;
      map.items.push(entry);
    } else {
      const map = doc.createNode({}) as YAMLMap;
      map.items.push(entry);
      root.items.splice(research.index + 1, 0, doc.createPair("company", map));
    }
  }
  researchMap.items.splice(was.index, 1);
  if (researchMap.items.length === 0) root.items.splice(research.index, 1);
  return { text: doc.toString(FORMAT), change: "move `research.companyDomains` to `company.domains`" };
};

/** The JSON of `v` with object keys sorted: two values that mean the same print the same. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/** config.yaml as the loader reads it, minus what migrate may change in form only. */
function configMeaning(text: string): string {
  const raw = parseDocument(text).toJS() ?? {};
  const parsed = PersonaConfig.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new MigrateRefused(
      `it doesn't load now (${i ? `${i.path.join(".") || "the file"}: ${i.message}` : "invalid"}): fix it first (\`fushid --check\` says why)`,
    );
  }
  const { schemaVersion: _, ...c } = structuredClone(parsed.data);
  delete c.sessions.companyHosts;
  delete c.research.companyDomains;
  return canonical(c);
}

/** acl.yaml as YAML values, minus `schemaVersion`: migrate adds only that. */
function aclMeaning(text: string): string {
  const raw = (parseDocument(text).toJS() ?? {}) as Record<string, unknown>;
  const { schemaVersion: _, ...rest } = raw;
  return canonical(rest);
}

function planFile(
  file: string,
  version: VersionedFile,
  steps: readonly Step[],
  meaning: (text: string) => string,
): FilePlan {
  const name = version.name;
  let before: string;
  try {
    before = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { file, name, state: "missing", changes: [] };
    throw err;
  }
  try {
    const problem = versionProblem(parse(before).toJS(), version);
    if (problem) throw new MigrateRefused(problem);
    const was = meaning(before);
    let text = before;
    const changes: string[] = [];
    for (const step of steps) {
      const r = step(text);
      if (!r) continue;
      text = r.text;
      changes.push(r.change);
    }
    if (text === before) return { file, name, state: "current", changes: [], before };
    if (meaning(text) !== was)
      throw new MigrateRefused("the rewrite would change what it means (a bug: nothing written)");
    return { file, name, state: "changes", changes, before, after: text };
  } catch (err) {
    if (!(err instanceof MigrateRefused)) throw err;
    const refusal = err.message.startsWith(name) ? err.message : `${name}: ${err.message}`;
    return { file, name, state: "refused", changes: [], before, refusal };
  }
}

/** What `fushi config migrate` would do to the persona's config.yaml and acl.yaml; reads only. */
export function planMigration(files: { personaConfigFile: string; aclFile: string }): FilePlan[] {
  return [
    planFile(
      files.personaConfigFile,
      CONFIG_FILE,
      [moveCompanyDomains, renameListKey("sessions", "companyHosts", "internalHosts"), addSchemaVersion],
      configMeaning,
    ),
    planFile(files.aclFile, ACL_FILE, [addSchemaVersion], aclMeaning),
  ];
}

/** `config.yaml.pre-migrate-20261122T101500Z.bak`, beside the file. */
export function backupName(file: string, now: Date): string {
  const ts = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `${file}.pre-migrate-${ts}.bak`;
}

/**
 * Writes one planned file: its backup first (the bytes read, the file's mode, never over another file), then
 * the new text atomically, if the file is still what was read. Returns the backup's path.
 */
export function applyPlan(plan: FilePlan, now: Date): string {
  if (plan.state !== "changes" || plan.after === undefined || plan.before === undefined)
    throw new Error(`${plan.name}: nothing to write`);
  if (readFileSync(plan.file, "utf8") !== plan.before)
    throw new Error(`${plan.name} changed since it was read: nothing written; run it again`);
  const mode = statSync(plan.file).mode & 0o777;
  let backup = backupName(plan.file, now);
  for (let i = 1; existsQuiet(backup); i++)
    backup = backupName(plan.file, now).replace(/\.bak$/, `-${i}.bak`);
  // The bytes read, never over another file, with the file's own mode (the ACL and config are 0600).
  writeFileSync(backup, plan.before, { flag: "wx", mode });
  chmodSync(backup, mode);
  writeFileAtomic(plan.file, plan.after, mode);
  return backup;
}

function existsQuiet(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why migrating now could leave FUSHI unable to start, or undefined. While an upgrade waits in `app/next` or
 * runs on trial (not promoted), a trial that doesn't confirm falls back to the release before it, and a
 * release older than the first to read `schemaVersion` refuses a file that has it (the schemas refuse unknown
 * keys). So migrate waits for the promotion.
 */
export function upgradeGuard(home: string): string | undefined {
  const app = join(home, "app");
  const next = linkTarget(app, "next");
  if (next)
    return `an upgrade is waiting to start (${join(app, "next")} → ${basename(next)}): if its trial doesn't confirm, the release before it runs again, and a release older than this one refuses config files with \`schemaVersion\`. Run it again once the upgrade is promoted (\`fushi status\`)`;
  const s = listStates(home)[0];
  if (s && !s.reportedAt && (s.state === "switching" || s.state === "trial"))
    return `${s.to.version} is on trial (upgrade ${s.id}), not promoted yet: if the trial doesn't confirm, ${s.from.version} runs again, and a release older than this one refuses config files with \`schemaVersion\`. Run it again once \`fushi status\` shows ${s.to.version} live`;
  return undefined;
}

/** A unified diff of two texts, line by line, with 3 lines of context; empty when they are the same. */
export function unifiedDiff(a: string, b: string, from: string, to: string): string[] {
  if (a === b) return [];
  const x = splitLines(a);
  const y = splitLines(b);
  const ops = lineOps(x, y);
  const out = [`--- ${from}`, `+++ ${to}`];
  const CONTEXT = 3;
  let i = 0;
  while (i < ops.length) {
    if ((ops[i] as Op).kind === " ") {
      i++;
      continue;
    }
    const start = Math.max(0, i - CONTEXT);
    let end = i;
    // Extend over changes closer than twice the context.
    for (let j = i; j < ops.length; j++) {
      if ((ops[j] as Op).kind !== " ") end = j;
      else if (j - end > 2 * CONTEXT) break;
    }
    const stop = Math.min(ops.length, end + CONTEXT + 1);
    const hunk = ops.slice(start, stop);
    const first = hunk[0] as Op;
    const aCount = hunk.filter((o) => o.kind !== "+").length;
    const bCount = hunk.filter((o) => o.kind !== "-").length;
    const aStart = aCount === 0 ? first.a : first.a + 1;
    const bStart = bCount === 0 ? first.b : first.b + 1;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const o of hunk) out.push(`${o.kind}${o.line}`);
    i = stop;
  }
  return out;
}

interface Op {
  kind: " " | "-" | "+";
  line: string;
  /** Lines of `a` and `b` before this one. */
  a: number;
  b: number;
}

function splitLines(t: string): string[] {
  const lines = t.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The edit script of the longest common subsequence (config files are small). */
function lineOps(x: readonly string[], y: readonly string[]): Op[] {
  const n = x.length;
  const m = y.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      (lcs[i] as Uint32Array)[j] =
        x[i] === y[j]
          ? ((lcs[i + 1] as Uint32Array)[j + 1] as number) + 1
          : Math.max((lcs[i + 1] as Uint32Array)[j] as number, (lcs[i] as Uint32Array)[j + 1] as number);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      ops.push({ kind: " ", line: x[i] as string, a: i, b: j });
      i++;
      j++;
    } else if (
      i < n &&
      (j === m || ((lcs[i + 1] as Uint32Array)[j] as number) >= ((lcs[i] as Uint32Array)[j + 1] as number))
    ) {
      ops.push({ kind: "-", line: x[i] as string, a: i, b: j });
      i++;
    } else {
      ops.push({ kind: "+", line: y[j] as string, a: i, b: j });
      j++;
    }
  }
  return ops;
}

/**
 * Why fushid won't read the persona's config.yaml or acl.yaml for its `schemaVersion` (`fushi doctor`, which
 * works while fushid is down for it), one line per file; a missing or unparseable file is fushid's own report.
 */
export function versionProblems(
  files: { personaConfigFile: string; aclFile: string },
  label = (f: string) => f,
): string[] {
  const out: string[] = [];
  for (const [file, version] of [
    [files.personaConfigFile, CONFIG_FILE],
    [files.aclFile, ACL_FILE],
  ] as const) {
    let raw: unknown;
    try {
      raw = parseDocument(readFileSync(file, "utf8")).toJS();
    } catch {
      continue;
    }
    const problem = versionProblem(raw, version, label(file));
    if (problem) out.push(problem);
  }
  return out;
}
