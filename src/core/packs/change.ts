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
// policy.yaml. pack.yaml's `name`, `version`, `schemaVersion` and `selfCheck` aren't among them: fushid bumps
// the version itself (`bumpPatch`), so the owner never has to, and the self-check is the owner's own. Anything an operation didn't name that changes anyway (a
// YAML alias shares a node) refuses the request.
//
// The YAML writer reformats some lines it didn't change (a flow collection's spacing): `keepLayout` keeps
// the original bytes everywhere the change didn't reach, so the card's diff is the edit.
//
// A tool added or removed (owner decision 2026-12-11, walkthrough §3.6): `add_tool` names the new tool, a
// `like` tool of the same pack whose program it runs, the `like` tool's sandbox fields it takes whole (`copy`),
// and a `value` holding only what a session may write (`ADD_VALUE_KEYS`). fushid writes the entry right after
// the `like` tool, in that tool's tools.yaml, under its own comment, and sets the rest itself: user-level, owner
// only, risky, replay fixture. `remove_tool` deletes a tool's entry. The planner then holds the result to the
// rules for a session-written tool (./authored.ts). A session's `change` never lowers a user-level tool's
// class: that is the owner's own edit.
//
// pack.yaml's `programs.<p>.env` (owner decision 2026-12-19, clean writers step 1): a session changes only a
// value the owner classified `editable`, set whole, as a string (`programsProblem`, on what the edit does, not
// on the operations' paths). A `visible`, `secret` or unclassified value, a name added or removed, and the
// classification lists themselves are the owner's, at the terminal.
//
// A knowledge doc (owner decision 2026-12-19, clean writers step 2: the pack editor changes a pack's knowledge
// docs too): `edit_doc` replaces one exact text in an existing doc under `knowledge/` (`find`, which must occur
// there exactly once, by `value`), so the rest of the doc stays byte for byte, the text FUSHI hides when it
// shows the doc included. A new or removed doc file stays the owner's own edit.
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Node,
  parse,
  parseDocument,
  type ToStringOptions,
  visit,
} from "yaml";
import {
  addItem,
  type ConfigOp,
  type ConfigOpName,
  changedKeyPaths,
  dropItem,
  js,
  MAX_OPS,
  MAX_VALUE_CHARS,
  readOp,
  valueProblem,
} from "../config/requests.ts";
import {
  ENV_CLASSES,
  envClassOf,
  isPackVersion,
  PROGRAM_ENV_VALUE_MAX,
  TOOL_NAME,
  ToolSpec,
} from "../manifests/schema.ts";
import { editScript } from "./card.ts";
import { visibleName } from "./visible.ts";

/** The files a `file` operation names; a tool's fields are named by `tool`. */
export const PACK_CHANGE_FILES = ["pack.yaml", "policy.yaml"] as const;
export type PackChangeFile = (typeof PACK_CHANGE_FILES)[number];

/**
 * pack.yaml's keys fushid keeps: the pack's name and format, the version it bumps itself, and the pack's
 * self-check (owner decision 2026-12-18), the owner's own guard on every version, which a change it checks
 * never edits.
 */
const PACK_YAML_FIXED = new Set(["name", "version", "schemaVersion", "selfCheck"]);

/** Keys whose strings name a place or a host in a pack's files, beyond config's: printable ASCII only. */
const PACK_ASCII = new Set(["credentials", "env"]);

/** A tools.yaml: the pack's own, or a skill's. */
export const TOOLS_FILE = /^(?:tools\.yaml|skills\/[^/]+\/tools\.yaml)$/;

/** One operation on a pack's files: a key path in a tool's entry (by its name), or in pack.yaml or policy.yaml. */
export interface FieldOp extends ConfigOp {
  /** The tool whose entry the path is in, in the tools.yaml that declares it. */
  tool?: string;
  /** Or the file the path is in. */
  file?: PackChangeFile;
}

/** The sandbox fields an added tool may take from its `like` tool, each whole. */
export const COPY_FIELDS = ["hosts", "keychain", "credentials", "writable", "env"] as const;
export type CopyField = (typeof COPY_FIELDS)[number];

/** What an added tool's `value` may hold; fushid sets every other field itself. */
export const ADD_VALUE_KEYS = [
  "description",
  "args",
  "argv",
  "timeoutMs",
  "cap",
  "okExitCodes",
  "output",
  "errorTokens",
] as const;

/** A new tool, written by a session, modelled on `like` (owner decision 2026-12-11). */
export interface AddToolOp {
  op: "add_tool";
  /** The new tool's name. */
  tool: string;
  /** A tool of the same pack: the new tool runs its program. */
  like: string;
  /** The `like` tool's sandbox fields the new tool takes, each whole. */
  copy: CopyField[];
  /** Its description, arguments, `argv` (the command after the program), time limit, cap and output. */
  value: Record<string, unknown>;
}

/** A tool's entry deleted from the tools.yaml that declares it. */
export interface RemoveToolOp {
  op: "remove_tool";
  tool: string;
}

/**
 * One exact text in an existing knowledge doc replaced (owner decision 2026-12-19): `find` occurs there
 * exactly once, as the doc stands after the request's earlier operations.
 */
export interface EditDocOp {
  op: "edit_doc";
  /** The doc's path in the pack: `knowledge/…/<name>.md`. */
  doc: string;
  find: string;
  /** What replaces it (empty: it goes). */
  value: string;
}

export type PackOp = FieldOp | AddToolOp | RemoveToolOp | EditDocOp;

/** A knowledge doc's path in a pack, as `edit_doc` names it: under `knowledge/`, a `.md` file. */
export const DOC_PATH = /^knowledge\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.md$/;

/**
 * Whether `o` is a key path's operation (`set`, `unset`, `add`, `drop`), not a tool added or removed or a doc
 * edited.
 */
export function isFieldOp(o: PackOp): o is FieldOp {
  return o.op !== "add_tool" && o.op !== "remove_tool" && o.op !== "edit_doc";
}

/** `edit_doc` as fushid reads it, or why it isn't one. */
function readEditDoc(r: Record<string, unknown>, which: string): EditDocOp | { refused: string } {
  if (Object.keys(r).some((k) => !["op", "doc", "find", "value"].includes(k)))
    return { refused: `${which}: \`edit_doc\` takes only \`op\`, \`doc\`, \`find\` and \`value\`` };
  if (typeof r.doc !== "string" || r.doc.includes("..") || !DOC_PATH.test(r.doc))
    return {
      refused: `${which}: \`doc\` is a knowledge doc's path in the pack, such as knowledge/runbooks/retries.md`,
    };
  if (typeof r.find !== "string" || r.find === "")
    return { refused: `${which}: \`find\` is the exact text to replace, as the doc has it, not empty` };
  if (typeof r.value !== "string") return { refused: `${which}: \`value\` is the text that replaces it` };
  for (const [k, v] of [
    ["find", r.find],
    ["value", r.value],
  ] as const)
    if (v.length > MAX_VALUE_CHARS)
      return { refused: `${which}: \`${k}\` is over ${MAX_VALUE_CHARS} characters: split the edit` };
  return { op: "edit_doc", doc: r.doc, find: r.find, value: r.value };
}

/**
 * The comment fushid writes above a tool a session wrote (`add_tool`): how a later `change` knows it, so its
 * literals stay held to the whole literal rule (./authored.ts `changedToolProblem`). The owner adopts such a
 * tool as their own by deleting the comment.
 */
export const SESSION_WRITTEN_NOTE = "Added through FUSHI: proposed by a session";

/** Whether the tool at `index` of a tools.yaml's list carries `SESSION_WRITTEN_NOTE` above it. */
function writtenBySession(doc: Document, index: number): boolean {
  const list = doc.get("tools", true);
  if (!isSeq(list)) return false;
  const item = list.items[index];
  const notes = [
    isNode(item) ? item.commentBefore : undefined,
    // The first item's comment is the list's own.
    index === 0 ? list.commentBefore : undefined,
  ];
  return notes.some((c) => typeof c === "string" && c.includes(SESSION_WRITTEN_NOTE));
}

/** Defaults for an added tool's required fields the session left out. */
export const ADDED_DEFAULTS = { timeoutMs: 60_000, cap: { bytes: 16_384, lines: 400 } } as const;

/** An added tool's entry, field by field, in this order: fushid's fields after the session's, copies last. */
const ADDED_ORDER = [
  "name",
  "description",
  "args",
  "command",
  "timeoutMs",
  "cap",
  "okExitCodes",
  "output",
  "errorTokens",
  "dataClass",
  "profiles",
  "risky",
  "replay",
  ...COPY_FIELDS,
] as const;

/** `add_tool` as fushid reads it, or why it isn't one. */
function readAddTool(r: Record<string, unknown>, which: string): AddToolOp | { refused: string } {
  if (Object.keys(r).some((k) => !["op", "tool", "like", "copy", "value"].includes(k)))
    return {
      refused: `${which}: \`add_tool\` takes only \`op\`, \`tool\`, \`like\`, \`copy\` and \`value\``,
    };
  if (typeof r.tool !== "string" || !TOOL_NAME.test(r.tool))
    return { refused: `${which}: \`tool\` is the new tool's name, lower_snake_case` };
  if (typeof r.like !== "string" || !TOOL_NAME.test(r.like) || r.like === r.tool)
    return {
      refused: `${which}: \`like\` is an existing tool's name, not the new tool's: the new tool runs its program and may copy its sandbox fields`,
    };
  const copy = r.copy ?? [];
  if (
    !Array.isArray(copy) ||
    !copy.every((c) => (COPY_FIELDS as readonly unknown[]).includes(c)) ||
    new Set(copy).size !== copy.length
  )
    return {
      refused: `${which}: \`copy\` lists hosts, keychain, credentials, writable or env, each once: the \`like\` tool's fields the new tool takes whole`,
    };
  const v = r.value;
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return { refused: `${which}: \`value\` is the new tool's fields, an object` };
  const bad = valueProblem(v, undefined, 0, { markup: true, ascii: PACK_ASCII });
  if (bad) return { refused: `${which}: ${bad}` };
  const stray = Object.keys(v).find((k) => !(ADD_VALUE_KEYS as readonly string[]).includes(k));
  if (stray !== undefined)
    return {
      refused: `${which}: \`value\` may hold only ${ADD_VALUE_KEYS.slice(0, -1).join(", ")} and ${ADD_VALUE_KEYS.at(-1)}, not \`${stray}\`: fushid sets dataClass, profiles, risky and replay itself, and a sandbox field (hosts, keychain, credentials, writable, env) only by \`copy\` from \`like\``,
    };
  const value = v as Record<string, unknown>;
  if (typeof value.description !== "string" || value.description === "")
    return {
      refused: `${which}: \`value.description\` is required: what sessions read to decide when to call the tool`,
    };
  if (
    !Array.isArray(value.argv) ||
    value.argv.length === 0 ||
    !value.argv.every((a) => typeof a === "string")
  )
    return { refused: `${which}: \`value.argv\` is the command after the program: a list of strings` };
  if ((value.argv as string[]).some((a) => a.includes("{source:")))
    return {
      refused: `${which}: \`value.argv\` runs a script from a skills source, which a session-written tool never does`,
    };
  if (JSON.stringify(value).length > MAX_VALUE_CHARS)
    return { refused: `${which}: the value is over ${MAX_VALUE_CHARS} characters` };
  return {
    op: "add_tool",
    tool: r.tool,
    like: r.like,
    copy: copy as CopyField[],
    value: JSON.parse(JSON.stringify(value)) as Record<string, unknown>,
  };
}

/** `change`'s operations as fushid reads them, or why they aren't: each names a `tool` or a `file`, not both. */
export function readPackOps(raw: unknown): PackOp[] | { refused: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { refused: "`change` needs `ops`" };
  if (raw.length > MAX_OPS) return { refused: `at most ${MAX_OPS} operations in one request` };
  const out: PackOp[] = [];
  for (const [n, x] of raw.entries()) {
    const which = `operation ${n + 1}`;
    const kind =
      typeof x === "object" && x !== null && !Array.isArray(x)
        ? (x as Record<string, unknown>).op
        : undefined;
    if (kind === "add_tool") {
      const a = readAddTool(x as Record<string, unknown>, which);
      if ("refused" in a) return a;
      out.push(a);
      continue;
    }
    if (kind === "edit_doc") {
      const d = readEditDoc(x as Record<string, unknown>, which);
      if ("refused" in d) return d;
      out.push(d);
      continue;
    }
    if (kind === "remove_tool") {
      const r = x as Record<string, unknown>;
      if (Object.keys(r).some((k) => k !== "op" && k !== "tool"))
        return { refused: `${which}: \`remove_tool\` takes only \`op\` and \`tool\`` };
      if (typeof r.tool !== "string" || !TOOL_NAME.test(r.tool))
        return { refused: `${which}: \`tool\` is a tool's name, lower_snake_case` };
      out.push({ op: "remove_tool", tool: r.tool });
      continue;
    }
    // A program's fixed environment value (owner decision 2026-12-19): its own limit, not an operation's. A
    // CLI's command policy runs past 4,000 characters, and an editable one is set whole.
    const envValue = programEnvValue(x);
    if (envValue !== undefined && envValue.length > PROGRAM_ENV_VALUE_MAX)
      return {
        refused: `${which}: a program's environment value is at most ${PROGRAM_ENV_VALUE_MAX} characters`,
      };
    const r = readOp(x, which, {
      keys: ["tool", "file"],
      only: "only `op`, `tool` or `file`, `path` and `value`",
      // Every value is shown in a code block (the card's diff): a backtick, `<` or `>` is shown as it is.
      rules: { markup: true, ascii: PACK_ASCII },
      // As JSON, each character of a printable ASCII string is at most two.
      ...(envValue !== undefined ? { maxChars: () => 2 * PROGRAM_ENV_VALUE_MAX + 2 } : {}),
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
        refused: `${which}: pack.yaml's \`${top}\` isn't changed this way${top === "version" ? " (fushid bumps the version itself)" : top === "selfCheck" ? " (the pack's own check on every version: the owner edits it)" : ""}`,
      };
    const list = r.op.path[2];
    if (
      file === "pack.yaml" &&
      top === "programs" &&
      typeof list === "string" &&
      (ENV_CLASSES as readonly string[]).includes(list)
    )
      return { refused: `${which}: ${classificationIsOwners(String(r.op.path[1]), list)}` };
    out.push({ ...r.op, file: file as PackChangeFile });
  }
  return opsTogether(out) ?? out;
}

/**
 * Why these operations can't go in one request, or undefined: one `add_tool` at most, with `remove_tool`
 * operations only, never removing the tool it adds or its `like`; no tool removed twice.
 */
function opsTogether(ops: readonly PackOp[]): { refused: string } | undefined {
  const adds = ops.filter((o): o is AddToolOp => o.op === "add_tool");
  if (adds.length > 1) return { refused: "one `add_tool` per request: one new tool per card" };
  const add = adds[0];
  if (add && ops.some((o) => isFieldOp(o) || o.op === "edit_doc"))
    return {
      refused:
        "an `add_tool` goes only with `remove_tool` operations: change other tools and docs in a request of their own",
    };
  const removed = new Set<string>();
  for (const [n, o] of ops.entries()) {
    if (o.op !== "remove_tool") continue;
    const which = `operation ${n + 1}`;
    if (add && (o.tool === add.tool || o.tool === add.like))
      return { refused: `${which}: a request can't remove the tool it adds, or its \`like\`` };
    if (removed.has(o.tool)) return { refused: `${which}: tool \`${o.tool}\` is removed twice` };
    removed.add(o.tool);
  }
  return undefined;
}

const VERB: Record<ConfigOpName, string> = { set: "set", unset: "remove", add: "add to", drop: "drop from" };

/** Where an operation is, in words: `tools[acme_stats].keychain`, `policy.yaml id_patterns`, `tools[x]`. */
export function opWhere(o: PackOp): string {
  if (o.op === "edit_doc") return o.doc;
  if (!isFieldOp(o)) return `tools[${o.tool}]`;
  return o.tool !== undefined ? `tools[${o.tool}].${o.path.join(".")}` : `${o.file} ${o.path.join(".")}`;
}

/**
 * `set tools[acme_stats].keychain; add to policy.yaml id_patterns; add_tool doc_update like doc_read`: key
 * paths and tool names only, never a value.
 */
export function packOpsPaths(ops: readonly PackOp[]): string {
  return ops
    .map((o) =>
      o.op === "add_tool"
        ? `add_tool ${o.tool} like ${o.like}`
        : o.op === "remove_tool"
          ? `remove_tool ${o.tool}`
          : o.op === "edit_doc"
            ? `edit_doc ${o.doc}`
            : `${VERB[o.op]} ${opWhere(o)}`,
    )
    .join("; ");
}

/** An operation as a request carries it (the input a card pins): `readPackOps` reads it back the same. */
export function packOpInput(o: PackOp): PackOp {
  if (o.op === "add_tool") return { op: o.op, tool: o.tool, like: o.like, copy: [...o.copy], value: o.value };
  if (o.op === "remove_tool") return { op: o.op, tool: o.tool };
  if (o.op === "edit_doc") return { op: o.op, doc: o.doc, find: o.find, value: o.value };
  return {
    op: o.op,
    ...(o.tool !== undefined ? { tool: o.tool } : o.file !== undefined ? { file: o.file } : {}),
    path: [...o.path],
    ...(o.op === "unset" ? {} : { value: o.value }),
  };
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
  /**
   * Each tool a key path's operation names, its entry as the source says it before and after the edit
   * (aliases resolved): what a session's change introduces or alters (./authored.ts `changedToolProblem`).
   */
  fieldTools: Array<{
    name: string;
    before: Record<string, unknown> | undefined;
    after: Record<string, unknown> | undefined;
    /** A tool a session wrote (`SESSION_WRITTEN_NOTE` above its entry). */
    bySession: boolean;
  }>;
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
  /** The tools.yaml declaring tool `name` and its place in the list, as the edit stands; none: undefined. */
  const locate = (name: string): { file: string; index: number } | EditRefusal | undefined => {
    const hits: Array<{ file: string; index: number }> = [];
    for (const f of toolFiles) {
      const d = open(f);
      if ("ok" in d) return d;
      const list = d.doc.get("tools", true);
      if (!isSeq(list)) continue;
      list.items.forEach((it, index) => {
        if (isMap(it) && it.get("name") === name) hits.push({ file: f, index });
      });
    }
    if (hits.length > 1)
      return { ok: false, reason: `the pack's source declares tool \`${name}\` more than once` };
    return hits[0];
  };
  const declared = (name: string): { file: string; index: number } | EditRefusal => {
    const hit = locate(name);
    return hit ?? { ok: false, reason: `the pack's source declares no tool \`${name}\`` };
  };
  const where = (o: FieldOp): { file: string; at: Array<string | number> } | EditRefusal => {
    if (o.file !== undefined) return { file: o.file, at: [...o.path] };
    const hit = declared(o.tool as string);
    if ("ok" in hit) return hit;
    return { file: hit.file, at: ["tools", hit.index, ...o.path] };
  };
  const before = new Map<string, unknown>();
  /** Each file's operations, by their logical paths (a tool's as `tools.<name>.…`) for the alias check. */
  const named = new Map<string, string[][]>();
  /** The tools key path operations name, by the file that declares each. */
  const fieldTools = new Map<string, string>();
  /** The tools key path operations name that a session wrote. */
  const bySession = new Set<string>();
  /** Each knowledge doc an `edit_doc` changes, its text as the edit stands. */
  const texts = new Map<string, string>();
  for (const [n, o] of ops.entries()) {
    if (o.op === "edit_doc") {
      const why = editDoc(files, texts, o);
      if (why) return { ok: false, reason: `operation ${n + 1} (\`edit_doc ${o.doc}\`): ${why}` };
      continue;
    }
    if (!isFieldOp(o)) {
      const t = o.op === "add_tool" ? addTool(o, locate, declared, open) : removeTool(o, declared, open);
      if ("ok" in t) return t;
      if (!before.has(t.file)) before.set(t.file, t.before);
      named.set(t.file, [...(named.get(t.file) ?? []), ["tools", o.tool]]);
      continue;
    }
    const w = where(o);
    if ("ok" in w) return w;
    const d = open(w.file);
    if ("ok" in d) return d;
    if (!before.has(w.file)) before.set(w.file, d.doc.toJS());
    const classAt = o.tool !== undefined && o.path[0] === "dataClass" ? w.at.slice(0, 2) : undefined;
    const was = classAt ? js(d.doc.getIn([...classAt, "dataClass"])) : undefined;
    const why = applyOp(d.doc, w.at, o);
    if (why) return { ok: false, reason: `operation ${n + 1} (\`${opWhere(o)}\`): ${why}` };
    // A user-level tool's class is lowered only by the owner's own edit (owner decision 2026-12-11).
    if (classAt && was === "user-level" && js(d.doc.getIn([...classAt, "dataClass"])) !== "user-level")
      return {
        ok: false,
        reason: `operation ${n + 1} (\`${opWhere(o)}\`): a user-level tool's class is lowered only by the owner's own edit (or kept clean by their own pin in config.yaml's sessions.taint)`,
      };
    const logical = o.tool !== undefined ? ["tools", o.tool, ...o.path] : [...o.path];
    named.set(w.file, [...(named.get(w.file) ?? []), logical]);
    if (o.tool !== undefined) {
      fieldTools.set(o.tool, w.file);
      if (writtenBySession(d.doc, w.at[1] as number)) bySession.add(o.tool);
    }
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
  const docsChanged = [...texts].filter(([f, t]) => t !== (files.get(f) as Buffer).toString("utf8"));
  if (changed.length === 0 && docsChanged.length === 0)
    return { ok: false, reason: "nothing to change: the pack's source already says so" };
  // A program's fixed environment: only an editable value changes, whatever the operations' paths.
  if (before.has("pack.yaml")) {
    const why = programsProblem(before.get("pack.yaml"), afterOf.get("pack.yaml"));
    if (why) return { ok: false, reason: why };
  }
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
  for (const [f, t] of docsChanged) {
    const buf = Buffer.from(t, "utf8");
    edits.push({ path: f, before: files.get(f) as Buffer, after: buf });
    out.set(f, buf);
  }
  edits.sort((a, b) => rankTools(a.path, b.path));
  const entry = (doc: unknown, name: string) =>
    ((doc as { tools?: unknown } | undefined)?.tools as Array<Record<string, unknown>> | undefined)?.find(
      (t) => t?.name === name,
    );
  return {
    ok: true,
    files: out,
    edits,
    version: { from, to },
    fieldTools: [...fieldTools].map(([name, f]) => ({
      name,
      before: entry(before.get(f), name),
      after: entry(afterOf.get(f), name),
      bySession: bySession.has(name),
    })),
  };
}

/**
 * `edit_doc` on the docs as the edit stands (`texts`, else the source's file): its `find` replaced, or why
 * not, in fushid's words (the session's own path and counts, never the doc's text).
 */
function editDoc(
  files: ReadonlyMap<string, Buffer>,
  texts: Map<string, string>,
  o: EditDocOp,
): string | undefined {
  let text = texts.get(o.doc);
  if (text === undefined) {
    const buf = files.get(o.doc);
    if (buf === undefined)
      return "the pack has no such doc: a new or removed doc file is the owner's own edit";
    text = buf.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(buf)) return "that doc isn't UTF-8 text, so FUSHI doesn't edit it";
  }
  const at = text.indexOf(o.find);
  if (at < 0)
    return "its `find` text isn't in the doc as it stands (FUSHI shows a doc with credential-looking text written <hidden>: pick text without any)";
  if (text.indexOf(o.find, at + 1) >= 0)
    return "its `find` text occurs more than once in the doc: make it longer, so it names one place";
  texts.set(o.doc, text.slice(0, at) + o.value + text.slice(at + o.find.length));
  return undefined;
}

/** The string an operation sets at pack.yaml's `programs.<p>.env.<NAME>`, if that is what it is. */
function programEnvValue(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const path = r.path;
  return r.op === "set" &&
    r.file === "pack.yaml" &&
    Array.isArray(path) &&
    path.length === 4 &&
    path[0] === "programs" &&
    path[2] === "env" &&
    typeof r.value === "string"
    ? r.value
    : undefined;
}

/** Why a session doesn't change program `program`'s classification list `list`. */
function classificationIsOwners(program: string, list: string): string {
  return `pack.yaml's \`programs.${visibleName(program)}.${list}\` is the owner's classification of the program's settings: only the owner changes it, at the terminal`;
}

/**
 * Why pack.yaml's edit, `before` to `after` (each the file as plain JSON), changes a program's fixed
 * environment beyond what a session may (owner decision 2026-12-19), or undefined: a classification list
 * changed; a name added or removed; a value changed that the owner didn't classify `editable` (as the source
 * says before the edit), or set to anything but a string. A program's key renamed is a name removed and one
 * added. Its other settings (`versionArgs`, `versionPattern`, `expect`) aren't this rule's.
 */
export function programsProblem(before: unknown, after: unknown): string | undefined {
  const programsOf = (doc: unknown): Record<string, Record<string, unknown>> => {
    const p = (doc as { programs?: unknown } | undefined)?.programs;
    return typeof p === "object" && p !== null && !Array.isArray(p)
      ? (p as Record<string, Record<string, unknown>>)
      : {};
  };
  const asMap = (x: unknown): Record<string, unknown> =>
    typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
  const a = programsOf(before);
  const b = programsOf(after);
  for (const program of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const pa = asMap(a[program]);
    const pb = asMap(b[program]);
    for (const list of ENV_CLASSES)
      if (!isDeepStrictEqual(pa[list], pb[list])) return classificationIsOwners(program, list);
    const ea = asMap(pa.env);
    const eb = asMap(pb.env);
    const where = (n: string) => `\`programs.${visibleName(program)}.env.${visibleName(n)}\``;
    for (const n of [...new Set([...Object.keys(ea), ...Object.keys(eb)])].sort()) {
      if (isDeepStrictEqual(ea[n], eb[n])) continue;
      if (!Object.hasOwn(ea, n))
        return `pack.yaml's ${where(n)} would be a new setting: only the owner adds one (and classifies it), at the terminal`;
      if (!Object.hasOwn(eb, n))
        return `pack.yaml's ${where(n)} would go: only the owner removes a setting, at the terminal (a session sets an editable one to a new value)`;
      const c = envClassOf(
        {
          editable: Array.isArray(pa.editable) ? (pa.editable as string[]) : undefined,
          visible: Array.isArray(pa.visible) ? (pa.visible as string[]) : undefined,
          secret: Array.isArray(pa.secret) ? (pa.secret as string[]) : undefined,
        },
        n,
      );
      if (c !== "editable")
        return `pack.yaml's ${where(n)} is ${c === "visible" ? "`visible`" : Array.isArray(pa.secret) && (pa.secret as string[]).includes(n) ? "`secret`" : "not classified (so `secret`)"}: a session changes only a value the owner classified \`editable\`; this one, and the classification, are the owner's to change, at the terminal`;
      if (typeof eb[n] !== "string")
        return `pack.yaml's ${where(n)} is set whole, as a string: quote a number or a boolean ("true", "30")`;
    }
  }
  return undefined;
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

type Opened = { text: string; doc: Document } | EditRefusal;
type Located = { file: string; index: number } | EditRefusal;

/**
 * `add_tool` made in the document of its `like` tool's tools.yaml: the new entry right after that tool's,
 * under fushid's comment, its program and the fields `copy` names taken from the `like` tool as the source
 * says them (aliases resolved), and fushid's own fields. Or why not.
 */
function addTool(
  o: AddToolOp,
  locate: (name: string) => Located | undefined,
  declared: (name: string) => Located,
  open: (path: string) => Opened,
): { file: string; before: unknown } | EditRefusal {
  const taken = locate(o.tool);
  if (taken && "ok" in taken) return taken;
  if (taken) return { ok: false, reason: `the pack's source declares tool \`${o.tool}\` already` };
  const at = declared(o.like);
  if ("ok" in at) return at;
  const d = open(at.file);
  if ("ok" in d) return d;
  const before = d.doc.toJS() as { tools: Array<Record<string, unknown>> };
  const like = before.tools[at.index] ?? {};
  const command = like.command;
  const cant = (why: string): EditRefusal => ({
    ok: false,
    reason: `\`like\` tool \`${o.like}\` ${why}: a session-written tool can't be like it`,
  });
  if (!Array.isArray(command) || typeof command[0] !== "string") return cant("has no command");
  if (command.some((c) => typeof c === "string" && c.includes("{source:")))
    return cant("runs a script from a skills source");
  if (like.role !== undefined) return cant("serves a role");
  const entry: Record<string, unknown> = {
    ...ADDED_DEFAULTS,
    ...o.value,
    name: o.tool,
    command: [command[0], ...(o.value.argv as string[])],
    dataClass: "user-level",
    profiles: ["owner"],
    risky: true,
    replay: "fixture",
  };
  delete entry.argv;
  for (const f of o.copy) {
    if (like[f] === undefined)
      return { ok: false, reason: `\`like\` tool \`${o.like}\` declares no \`${f}\` to copy` };
    entry[f] = like[f];
  }
  const ordered = Object.fromEntries(
    ADDED_ORDER.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]),
  );
  const list = d.doc.get("tools", true);
  if (!isSeq(list)) return { ok: false, reason: "a tools.yaml in the source has no list of tools" };
  const node = d.doc.createNode(ordered) as Node;
  flowSmall(node);
  node.commentBefore = ` ${SESSION_WRITTEN_NOTE}, like ${o.like}.`;
  const next = (list.items[at.index + 1] ?? list.items[at.index]) as Node | undefined;
  if (next?.spaceBefore) node.spaceBefore = true;
  list.items.splice(at.index + 1, 0, node);
  return { file: at.file, before };
}

/** `remove_tool`: the tool's entry deleted from the tools.yaml that declares it. Or why not. */
function removeTool(
  o: RemoveToolOp,
  declared: (name: string) => Located,
  open: (path: string) => Opened,
): { file: string; before: unknown } | EditRefusal {
  const at = declared(o.tool);
  if ("ok" in at) return at;
  const d = open(at.file);
  if ("ok" in d) return d;
  const before = d.doc.toJS();
  const list = d.doc.get("tools", true);
  if (!isSeq(list)) return { ok: false, reason: "a tools.yaml in the source has no list of tools" };
  list.items.splice(at.index, 1);
  return { file: at.file, before };
}

/** Short collections of plain values written in flow style (`cap: { bytes: 4096, lines: 40 }`), as packs do. */
function flowSmall(node: Node): void {
  const small = (n: Node) => JSON.stringify(js(n)).length <= 160;
  visit(node, {
    Map(_, m) {
      if (m.items.every((p) => isPair(p) && isScalar(p.key) && isScalar(p.value)) && small(m)) m.flow = true;
    },
    Seq(_, q) {
      if (q.items.every((x) => isScalar(x)) && small(q)) q.flow = true;
    },
  });
}

/**
 * A `set`'s new node `made`, with the node it replaces (`was`) kept wherever the two agree (owner decision
 * 2026-12-14): a list item or a map's value the set leaves as it was is the old node itself (its quoting, its
 * comments, its anchor), matched by its value first, then by its place; a collection keeps its flow or block
 * style; a changed text in an old one's place keeps that one's quoting. So `set tools[x].command` with one
 * literal changed writes, and the card's diff shows, that one item.
 */
function keepNodes(doc: Document, was: unknown, made: Node): Node {
  if (!isNode(was) || isAlias(was)) return made;
  const value = (n: unknown) => (isNode(n) ? n.toJS(doc) : n);
  if (isSeq(was) && isSeq(made)) {
    if (was.flow !== undefined) made.flow = was.flow;
    const used = new Set<number>();
    const olds = was.items.map(value);
    // The unchanged items first, wherever they moved, so a changed one never takes a kept one's node.
    const kept = made.items.map((x) => {
      const v = value(x);
      const j = olds.findIndex((o, k) => !used.has(k) && !isAlias(was.items[k]) && isDeepStrictEqual(o, v));
      if (j < 0) return undefined;
      used.add(j);
      return was.items[j] as Node;
    });
    made.items = made.items.map(
      (x, i) => kept[i] ?? (used.has(i) ? x : keepNodes(doc, was.items[i], x as Node)),
    ) as typeof made.items;
    return made;
  }
  if (isMap(was) && isMap(made)) {
    if (was.flow !== undefined) made.flow = was.flow;
    for (const pair of made.items) {
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      const old = was.items.find((q) => isScalar(q.key) && q.key.value === key);
      if (!old) continue;
      pair.key = old.key;
      pair.value = isDeepStrictEqual(value(old.value), value(pair.value))
        ? old.value
        : keepNodes(doc, old.value, pair.value as Node);
    }
    return made;
  }
  if (
    isScalar(was) &&
    isScalar(made) &&
    typeof was.value === "string" &&
    typeof made.value === "string" &&
    was.type
  )
    made.type = was.type;
  return made;
}

/** One operation on the document at `at` (a tool's entry by its index), or why it can't be made. */
function applyOp(doc: Document, at: ReadonlyArray<string | number>, o: FieldOp): string | undefined {
  try {
    switch (o.op) {
      case "set":
        if (isDeepStrictEqual(js(doc.getIn(at)), o.value)) return undefined;
        doc.setIn(at, keepNodes(doc, doc.getIn(at, true), doc.createNode(o.value) as Node));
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
    else if (a.length !== r0.length)
      // One value the original folds over several lines and the writer writes on one (a long policy string):
      // only its changed part is replaced, so its folds stay and the card's diff is that part's lines.
      out.push(
        ...((r0.length === 1 && r1.length === 1
          ? foldedSplice(a, r0[0] as string, r1[0] as string)
          : undefined) ?? r1),
      );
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

/**
 * The original's lines `a`, which fold to the writer's one line `r0` (each line's spaces at its ends dropped,
 * the first one's indentation kept, the lines joined by one space: a flow scalar, plain or quoted, written
 * over several lines, with its key), with only the part where `r0` and the edited line `r1` differ replaced
 * by `r1`'s text there. A changed part that starts at a fold starts at the line break; one that ends at a fold
 * keeps it. Undefined when `a` doesn't fold to exactly `r0` (a blank line, a comment, an escaped line end).
 * `render` keeps the result only if it parses exactly as the writer's.
 */
export function foldedSplice(a: readonly string[], r0: string, r1: string): string[] | undefined {
  if (a.length < 2) return undefined;
  const text = a.join("\n");
  // Each character of the folded line, by its offset in `text`; a fold's space at the line break before it.
  const at: number[] = [];
  let folded = "";
  let offset = 0;
  let end = 0;
  for (const [i, line] of a.entries()) {
    const body = i === 0 ? line.trimEnd() : line.trim();
    if (i > 0 && body === "") return undefined;
    const lead = i === 0 ? 0 : line.length - line.trimStart().length;
    if (i > 0) {
      folded += " ";
      at.push(end);
    }
    for (let k = 0; k < body.length; k++) at.push(offset + lead + k);
    folded += body;
    end = offset + lead + body.length;
    offset += line.length + 1;
  }
  if (folded !== r0) return undefined;
  const most = Math.min(r0.length, r1.length);
  let start = 0;
  while (start < most && r0[start] === r1[start]) start++;
  let tail = 0;
  while (tail < most - start && r0[r0.length - 1 - tail] === r1[r1.length - 1 - tail]) tail++;
  const offsetOf = (i: number) => (i < r0.length ? (at[i] as number) : end);
  return (
    text.slice(0, offsetOf(start)) +
    r1.slice(start, r1.length - tail) +
    text.slice(offsetOf(r0.length - tail))
  ).split("\n");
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
 * undefined: an update FUSHI applies from there is committed there once its trial holds (./commit.ts).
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
 * A field the loader filled in with its default (`risky: false`, `okExitCodes: [0]`, an empty list) isn't one,
 * nor is one the loader sets from elsewhere (`packHash`; `programEnv`, from pack.yaml's `programs`).
 */
export function declaredFields(t: ToolSpec): string[] {
  defaults ??= ToolSpec.parse(MINIMAL) as Record<string, unknown>;
  const d = defaults;
  return Object.entries(t)
    .filter(([k, v]) => {
      if (k === "name" || k === "packHash" || k === "programEnv" || v === undefined) return false;
      return k in MINIMAL || !(k in d) || !isDeepStrictEqual(d[k], v);
    })
    .map(([k]) => k)
    .sort();
}
