// A pack changed through FUSHI (owner decision 2026-12-11, config-requests walkthrough §3.5): what an owner
// DM session's `pack_request change` asks for. The session proposes typed operations on a pack's own files,
// as `config_request` does on config.yaml (../config/requests.ts `readOp`: `set` or `unset` a key path, `add`
// or `drop` a list item), and never writes or reads the source folder itself (owner decision 2026-12-04):
// fushid applies them to the source's YAML in memory, comments and order kept, and its install planner
// (./install.ts) checks and shows the result on one card. Only the owner's tap writes the edit into the source
// folder, exactly as the card showed it, and installs it.
//
// Three files only, each by its own address: a tool's entry by the tool's name in the tools.yaml that
// declares it (the pack's own or a skill's), never by its place in the list; or a key path in pack.yaml or
// policy.yaml. pack.yaml's `name`, `version` and `schemaVersion` aren't among them: fushid bumps the version
// itself (`bumpPatch`), so the owner never has to. Anything an operation didn't name that changes anyway (a
// YAML alias shares a node) refuses the request.
//
// The YAML writer reformats some lines it didn't change (a flow collection's spacing): `keepLayout` keeps
// the original bytes everywhere the change didn't reach, so the card's diff is the edit.
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Document, isMap, isSeq, parse, parseDocument, type ToStringOptions } from "yaml";
import {
  addItem,
  type ConfigOp,
  type ConfigOpName,
  changedKeyPaths,
  dropItem,
  js,
  MAX_OPS,
  readOp,
} from "../config/requests.ts";
import { isPackVersion, TOOL_NAME, ToolSpec } from "../manifests/schema.ts";
import { editScript } from "./card.ts";

/** The files a `file` operation names; a tool's fields are named by `tool`. */
export const PACK_CHANGE_FILES = ["pack.yaml", "policy.yaml"] as const;
export type PackChangeFile = (typeof PACK_CHANGE_FILES)[number];

/** pack.yaml's keys fushid keeps: the pack's name and format, and the version it bumps itself. */
const PACK_YAML_FIXED = new Set(["name", "version", "schemaVersion"]);

/** Keys whose strings name a place or a host in a pack's files, beyond config's: printable ASCII only. */
const PACK_ASCII = new Set(["credentials", "env"]);

/** A tools.yaml: the pack's own, or a skill's. */
export const TOOLS_FILE = /^(?:tools\.yaml|skills\/[^/]+\/tools\.yaml)$/;

/** One operation on a pack's files: a key path in a tool's entry (by its name), or in pack.yaml or policy.yaml. */
export interface PackOp extends ConfigOp {
  /** The tool whose entry the path is in, in the tools.yaml that declares it. */
  tool?: string;
  /** Or the file the path is in. */
  file?: PackChangeFile;
}

/** `change`'s operations as fushid reads them, or why they aren't: each names a `tool` or a `file`, not both. */
export function readPackOps(raw: unknown): PackOp[] | { refused: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { refused: "`change` needs `ops`" };
  if (raw.length > MAX_OPS) return { refused: `at most ${MAX_OPS} operations in one request` };
  const out: PackOp[] = [];
  for (const [n, x] of raw.entries()) {
    const which = `operation ${n + 1}`;
    const r = readOp(x, which, {
      keys: ["tool", "file"],
      only: "only `op`, `tool` or `file`, `path` and `value`",
      // Every value is shown in a code block (the card's diff): a backtick, `<` or `>` is shown as it is.
      rules: { markup: true, ascii: PACK_ASCII },
    });
    if ("refused" in r) return r;
    const { tool, file } = r.rest;
    if ((tool === undefined) === (file === undefined))
      return {
        refused: `${which}: name a \`tool\` (a key path in its entry) or a \`file\` (pack.yaml or policy.yaml), one of the two`,
      };
    if (tool !== undefined) {
      if (typeof tool !== "string" || !TOOL_NAME.test(tool))
        return { refused: `${which}: \`tool\` is a tool's name, lower_snake_case` };
      if (r.op.path[0] === "name")
        return {
          refused: `${which}: a tool's \`name\` is how operations find it; renaming a tool is the owner's own edit`,
        };
      out.push({ ...r.op, tool });
      continue;
    }
    if (typeof file !== "string" || !(PACK_CHANGE_FILES as readonly string[]).includes(file))
      return {
        refused: `${which}: \`file\` is pack.yaml or policy.yaml, and a tool's fields are named by \`tool\`. FUSHI changes only a pack's tools.yaml, policy.yaml and pack.yaml; its other files are the owner's own edit`,
      };
    const top = r.op.path[0] as string;
    if (file === "pack.yaml" && PACK_YAML_FIXED.has(top))
      return {
        refused: `${which}: pack.yaml's \`${top}\` isn't changed this way${top === "version" ? " (fushid bumps the version itself)" : ""}`,
      };
    out.push({ ...r.op, file: file as PackChangeFile });
  }
  return out;
}

const VERB: Record<ConfigOpName, string> = { set: "set", unset: "remove", add: "add to", drop: "drop from" };

/** Where an operation is, in words: `tools[acme_stats].keychain`, `policy.yaml id_patterns`. */
export function opWhere(o: PackOp): string {
  return o.tool !== undefined ? `tools[${o.tool}].${o.path.join(".")}` : `${o.file} ${o.path.join(".")}`;
}

/** `set tools[acme_stats].keychain; add to policy.yaml id_patterns`: key paths only, never a value. */
export function packOpsPaths(ops: readonly PackOp[]): string {
  return ops.map((o) => `${VERB[o.op]} ${opWhere(o)}`).join("; ");
}

/** One file the edit changes: its bytes before and after. */
export interface SourceFileEdit {
  path: string;
  before: Buffer;
  after: Buffer;
}

export type EditRefusal = { ok: false; reason: string; detail?: string };

export interface PackEdit {
  ok: true;
  /** The source's files with the edit made. */
  files: Map<string, Buffer>;
  /** The files it changes (pack.yaml for the version always among them). */
  edits: SourceFileEdit[];
  version: { from: string; to: string };
}

/** The kind of file, in a session's words: never a skill's folder name (the source's own text). */
function kindOf(path: string): string {
  return path === "pack.yaml" ? "pack.yaml" : path === "policy.yaml" ? "policy.yaml" : "a tools.yaml";
}

/**
 * The operations applied to the source's files in memory, then the version bumped (see the header). Why
 * not, in fushid's words (a session's own tool names and key paths, the kind of file); `detail`, for the
 * owner, may name the source's places.
 */
export function editPack(files: ReadonlyMap<string, Buffer>, ops: readonly PackOp[]): PackEdit | EditRefusal {
  if (ops.length === 0) return { ok: false, reason: "name at least one operation" };
  const docs = new Map<string, { text: string; doc: Document }>();
  const open = (path: string): { text: string; doc: Document } | EditRefusal => {
    const had = docs.get(path);
    if (had) return had;
    const buf = files.get(path);
    if (buf === undefined)
      return {
        ok: false,
        reason:
          path === "policy.yaml"
            ? "the pack's source has no policy.yaml: adding one is the owner's own edit"
            : "the pack's source has no pack.yaml",
      };
    const text = buf.toString("utf8");
    const doc = parseDocument(text);
    if (doc.errors.length > 0 || !isMap(doc.contents))
      return {
        ok: false,
        reason: `${kindOf(path)} in the source doesn't parse now: the owner fixes it first`,
      };
    const d = { text, doc };
    docs.set(path, d);
    return d;
  };
  // Each tool's file: the tools.yaml whose list holds an entry of that name.
  const toolFiles = [...files.keys()].filter((p) => TOOLS_FILE.test(p)).sort((a, b) => rankTools(a, b));
  const where = (o: PackOp): { file: string; at: Array<string | number> } | EditRefusal => {
    if (o.file !== undefined) return { file: o.file, at: [...o.path] };
    const hits: Array<{ file: string; index: number }> = [];
    for (const f of toolFiles) {
      const d = open(f);
      if ("ok" in d) return d;
      const list = d.doc.get("tools", true);
      if (!isSeq(list)) continue;
      list.items.forEach((it, index) => {
        if (isMap(it) && it.get("name") === o.tool) hits.push({ file: f, index });
      });
    }
    if (hits.length === 0) return { ok: false, reason: `the pack's source declares no tool \`${o.tool}\`` };
    if (hits.length > 1)
      return { ok: false, reason: `the pack's source declares tool \`${o.tool}\` more than once` };
    const hit = hits[0] as { file: string; index: number };
    return { file: hit.file, at: ["tools", hit.index, ...o.path] };
  };
  const before = new Map<string, unknown>();
  /** Each file's operations, by their logical paths (a tool's as `tools.<name>.…`) for the alias check. */
  const named = new Map<string, string[][]>();
  for (const [n, o] of ops.entries()) {
    const w = where(o);
    if ("ok" in w) return w;
    const d = open(w.file);
    if ("ok" in d) return d;
    if (!before.has(w.file)) before.set(w.file, d.doc.toJS());
    const why = applyOp(d.doc, w.at, o);
    if (why) return { ok: false, reason: `operation ${n + 1} (\`${opWhere(o)}\`): ${why}` };
    const logical = o.tool !== undefined ? ["tools", o.tool, ...o.path] : [...o.path];
    named.set(w.file, [...(named.get(w.file) ?? []), logical]);
  }
  // Each edited file as plain JSON. An operation that replaced or removed a node an alias elsewhere still
  // names leaves that alias unresolvable, and the YAML library throws, naming the source's anchor: that is
  // the alias refusal below, its words the owner's only.
  const afterOf = new Map<string, unknown>();
  for (const f of before.keys()) {
    const a = jsOf(docs.get(f)?.doc);
    if ("error" in a)
      return aliasRefusal(
        f,
        `an operation replaces or removes a node a YAML alias elsewhere in ${f} still names (${a.error.slice(0, 200)})`,
      );
    afterOf.set(f, a.value);
  }
  const changed = [...before].filter(([f, raw]) => !isDeepStrictEqual(raw, afterOf.get(f)));
  if (changed.length === 0)
    return { ok: false, reason: "nothing to change: the pack's source already says so" };
  // Effects, not only the operations' paths: everything that changed must be under a place an operation
  // named (a YAML alias shares one node between places).
  for (const [f, raw] of changed) {
    const keyed = f === "pack.yaml" || f === "policy.yaml" ? undefined : { list: "tools", key: "name" };
    const after = afterOf.get(f);
    const paths = named.get(f) ?? [];
    const loose = changedKeyPaths(raw, after, [], keyed).filter(
      (p) => !paths.some((o) => startsWith(p, o) || startsWith(o, p)),
    );
    if (loose.length > 0)
      return aliasRefusal(
        f,
        `the change would also change ${loose
          .slice(0, 5)
          .map((p) => p.join("."))
          .join(", ")} in ${f}, which no operation names (a YAML alias shares them)`,
      );
  }
  // The version, bumped by fushid: a patch release of what the source says now.
  const meta = open("pack.yaml");
  if ("ok" in meta) return meta;
  const from = meta.doc.get("version");
  if (!isPackVersion(from))
    return {
      ok: false,
      reason:
        "the pack's pack.yaml has no `version` the loader takes, so FUSHI can't bump it: the owner fixes it first",
    };
  const to = bumpPatch(from);
  if (!isPackVersion(to)) return { ok: false, reason: `pack.yaml's version ${from} can't be bumped` };
  meta.doc.set("version", to);
  const out = new Map(files);
  const edits: SourceFileEdit[] = [];
  for (const [f, d] of docs) {
    let text: string;
    try {
      text = render(d.text, d.doc);
    } catch (err) {
      // The YAML writer's words can quote the source: the owner's only.
      return {
        ok: false,
        reason: `${kindOf(f)} couldn't be written out as YAML with this change: the owner edits that`,
        detail: `${f} couldn't be written out as YAML with this change: ${errorText(err).slice(0, 300)}`,
      };
    }
    if (text === d.text) continue;
    const buf = Buffer.from(text, "utf8");
    edits.push({ path: f, before: files.get(f) as Buffer, after: buf });
    out.set(f, buf);
  }
  edits.sort((a, b) => rankTools(a.path, b.path));
  return { ok: true, files: out, edits, version: { from, to } };
}

/**
 * A change the file shares with places no operation names (a YAML alias): the session hears the kind of file;
 * `detail`, which names the source's places or quotes the YAML library, is the owner's only.
 */
function aliasRefusal(path: string, detail: string): EditRefusal {
  return {
    ok: false,
    reason: `the change would also change places in ${kindOf(path)} that no operation names (the file shares them through a YAML alias): the owner edits that`,
    detail,
  };
}

/** A document as plain JSON, or the YAML library's error (an alias whose node an operation removed). */
function jsOf(doc: Document | undefined): { value: unknown } | { error: string } {
  try {
    return { value: doc?.toJS() };
  } catch (err) {
    return { error: errorText(err) };
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The pack's own tools.yaml first, then skills' by path, pack.yaml and policy.yaml last. */
function rankTools(a: string, b: string): number {
  const r = (p: string) =>
    p === "tools.yaml" ? 0 : p.startsWith("skills/") ? 1 : p === "policy.yaml" ? 2 : 3;
  return r(a) - r(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((s, i) => s === path[i]);
}

/** One operation on the document at `at` (a tool's entry by its index), or why it can't be made. */
function applyOp(doc: Document, at: ReadonlyArray<string | number>, o: PackOp): string | undefined {
  try {
    switch (o.op) {
      case "set":
        if (isDeepStrictEqual(js(doc.getIn(at)), o.value)) return undefined;
        doc.setIn(at, doc.createNode(o.value));
        return undefined;
      case "unset":
        if (doc.hasIn(at)) doc.deleteIn(at);
        return undefined;
      case "add":
        return addItem(doc, at, o.value);
      case "drop":
        return dropItem(doc, at, o.value);
    }
  } catch (err) {
    return `the file's shape there doesn't take it: ${(err as Error).message.slice(0, 120)}`;
  }
  return undefined;
}

/**
 * A patch release of `v`: `2.3.0` → `2.3.1`; a pre-release becomes its release (`2.4.0-rc.1` → `2.4.0`, which
 * semantic versioning orders after it).
 */
export function bumpPatch(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v);
  if (!m) return v;
  const [, major, minor, patch, pre] = m as unknown as [string, string, string, string, string | undefined];
  return pre ? `${major}.${minor}.${patch}` : `${major}.${minor}.${(BigInt(patch) + 1n).toString()}`;
}

/** The edited document as text: the original bytes wherever the change didn't reach (`keepLayout`). */
function render(original: string, doc: Document): string {
  const crlf = original.includes("\r\n");
  const orig = crlf ? original.replace(/\r\n/g, "\n") : original;
  const opts: ToStringOptions = { lineWidth: 0, flowCollectionPadding: paddedFlow(orig) };
  const r0 = parseDocument(orig).toString(opts);
  const r1 = doc.toString(opts);
  let text = keepLayout(orig, r0, r1);
  // The merge must say exactly what the writer says; else the writer's text, whole.
  try {
    if (!isDeepStrictEqual(parse(text), parse(r1))) text = r1;
  } catch {
    text = r1;
  }
  return crlf ? text.replace(/\n/g, "\r\n") : text;
}

/** Whether the file writes flow collections with inner spaces (`{ a: 1 }`) more often than without. */
function paddedFlow(text: string): boolean {
  const padded = text.match(/:\s+[[{] /g)?.length ?? 0;
  const tight = text.match(/:\s+[[{][^\s\]}]/g)?.length ?? 0;
  return padded > tight;
}

/**
 * The writer's text `r1` (the edited document) with the original's own lines kept wherever nothing changed:
 * `r0` is the writer's text of the unedited document. Lines the original, `r0` and `r1` share are anchors;
 * between two anchors, the original's lines when `r0` and `r1` agree there, else `r1`'s.
 */
export function keepLayout(original: string, r0: string, r1: string): string {
  if (r0 === r1) return original;
  const A = original.split("\n");
  const R0 = r0.split("\n");
  const R1 = r1.split("\n");
  const aOf = pairs(A, R0, "b");
  const kOf = pairs(R0, R1, "a");
  const out: string[] = [];
  let pi = -1;
  let pj = -1;
  let pk = -1;
  const gap = (i: number, j: number, k: number) => {
    const a = A.slice(pi + 1, i);
    const r0 = R0.slice(pj + 1, j);
    const r1 = R1.slice(pk + 1, k);
    if (isDeepStrictEqual(r0, r1)) out.push(...a);
    else if (a.length !== r0.length) out.push(...r1);
    else {
      // Line for line (the writer reformats a line, it doesn't move one): a line the edit kept is the
      // original's at its place; only the lines the edit removed or added are the writer's.
      let t = 0;
      for (const op of editScript(r0, r1)) {
        if (op.op === "+") out.push(op.text);
        else {
          if (op.op === " ") out.push(a[t] as string);
          t++;
        }
      }
    }
  };
  for (let j = 0; j < R0.length; j++) {
    const i = aOf.get(j);
    const k = kOf.get(j);
    if (i === undefined || k === undefined || i <= pi || k <= pk) continue;
    gap(i, j, k);
    out.push(A[i] as string);
    pi = i;
    pj = j;
    pk = k;
  }
  gap(A.length, R0.length, R1.length);
  return out.join("\n");
}

/** The kept lines of the edit script from `a` to `b`: by `b`'s index (`side` "b") or `a`'s, the other's. */
function pairs(a: readonly string[], b: readonly string[], side: "a" | "b"): Map<number, number> {
  const out = new Map<number, number>();
  let ia = 0;
  let ib = 0;
  for (const op of editScript(a, b)) {
    if (op.op === " ") {
      if (side === "b") out.set(ib, ia);
      else out.set(ia, ib);
      ia++;
      ib++;
    } else if (op.op === "-") ia++;
    else ib++;
  }
  return out;
}

/**
 * The git checkout a folder is in (the nearest folder up from it, itself included, holding `.git`), or
 * undefined: a change there stays uncommitted, for the owner.
 */
export function gitCheckoutOf(dir: string): string | undefined {
  for (let at = dir; ; ) {
    try {
      lstatSync(join(at, ".git"));
      return at;
    } catch {}
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/** A tool declaring only what the format requires: its other fields as the loader fills them in. */
const MINIMAL = {
  name: "x",
  description: "x",
  command: ["x"],
  timeoutMs: 100,
  cap: { bytes: 1, lines: 1 },
  dataClass: "aggregate",
  profiles: ["owner"],
} as const;
let defaults: Record<string, unknown> | undefined;

/**
 * The fields a loaded tool declares (values not shown): `show`'s list, so a session can name an operation.
 * A field the loader filled in with its default (`risky: false`, `okExitCodes: [0]`, an empty list) isn't one.
 */
export function declaredFields(t: ToolSpec): string[] {
  defaults ??= ToolSpec.parse(MINIMAL) as Record<string, unknown>;
  const d = defaults;
  return Object.entries(t)
    .filter(([k, v]) => {
      if (k === "name" || k === "packHash" || v === undefined) return false;
      return k in MINIMAL || !(k in d) || !isDeepStrictEqual(d[k], v);
    })
    .map(([k]) => k)
    .sort();
}
