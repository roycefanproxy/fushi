// fushid's own writes to `repos.yaml` (walkthrough workspace.md §4): only from an owner-approved
// `workspace_request` (a new clone, an import, a conversion, a removal, a rename). Each write
//   - edits the file through the yaml library's Document API, so the owner's comments and order survive;
//   - checks the result against the registry schema, and every value it adds (one line, printable);
//   - compares the file's stamp with the one the owner's card was made from, and again just before the
//     rename (compare-and-swap): an edit in between refuses the write;
//   - re-parses what it wrote and diffs it against what it meant: exactly the intended change and nothing
//     else (a new entry has `allow: read` and no `setup`, `writable` or `hosts`). Anything else puts the
//     old file back and refuses.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isSeq, parse, parseDocument } from "yaml";
import { stampOf } from "../config/load.ts";
import { RepoRegistry } from "../config/schema.ts";

/** A new entry fushid writes: read only, owner-only, nothing that runs or widens a sandbox. */
export interface NewRepoEntry {
  id: string;
  name?: string;
  purpose?: string;
  remote: string;
  remoteInode?: string;
  defaultBranch: string;
  allow: "read";
  groupRead: false;
}

export type RepoChange =
  | { op: "add"; entry: NewRepoEntry }
  | { op: "remote"; id: string; remote: string }
  | { op: "remove"; id: string }
  | { op: "rename"; id: string; name: string };

export type RepoWrite = { ok: true; stamp: string } | { ok: false; reason: string };

/** Keys a new entry may carry; anything else is refused before the write. */
const NEW_KEYS = new Set([
  "id",
  "name",
  "purpose",
  "remote",
  "remoteInode",
  "defaultBranch",
  "allow",
  "groupRead",
]);
/** One line of printable text: no newline, no control or format characters. */
const ONE_LINE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;

/**
 * Whether `name` is a branch name `git check-ref-format --branch` accepts (its rules, checked here without
 * running git): no control characters, spaces, `~ ^ : ? * [ \`, `..`, `@{` or `//`; not `@`, not starting
 * with `-` or `/`, not ending with `/`, `.` or `.lock`; no component starting with `.` or ending in `.lock`.
 */
export function validBranchName(name: string): boolean {
  if (name === "" || name.length > 200 || name === "@") return false;
  if (/[\p{Cc} ~^:?*[\\]/u.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/** The plain-object registry the change should produce from `before` (the file as JS, not schema-filled). */
function expected(before: Record<string, unknown>, c: RepoChange): Record<string, unknown> {
  const out = structuredClone(before);
  const repos = Array.isArray(out.repos) ? (out.repos as Record<string, unknown>[]) : [];
  const at = (id: string) => repos.findIndex((r) => r.id === id);
  switch (c.op) {
    case "add":
      out.repos = [...repos, { ...c.entry }];
      break;
    case "remote":
      (repos[at(c.id)] as Record<string, unknown>).remote = c.remote;
      break;
    case "remove":
      repos.splice(at(c.id), 1);
      out.repos = repos;
      break;
    case "rename":
      (repos[at(c.id)] as Record<string, unknown>).name = c.name;
      break;
  }
  return out;
}

/** Why a change's own values are refused before the file is read, or undefined. */
function valueProblem(c: RepoChange): string | undefined {
  const values: unknown[] =
    c.op === "add"
      ? Object.values(c.entry)
      : c.op === "remote"
        ? [c.remote]
        : c.op === "rename"
          ? [c.name]
          : [];
  for (const v of values) if (typeof v === "string" && !ONE_LINE.test(v)) return "a value holds a line break";
  if (c.op === "add") {
    if (Object.keys(c.entry).some((k) => !NEW_KEYS.has(k))) return "a new entry carries an unexpected field";
    if (c.entry.allow !== "read" || c.entry.groupRead !== false)
      return "a new entry is read only and owner-only";
    if (!validBranchName(c.entry.defaultBranch)) return `\`${c.entry.defaultBranch}\` isn't a branch name`;
  }
  return undefined;
}

/**
 * Applies `c` to `file`. `expectStamp`: the file's stamp when the owner's card was made; a different stamp
 * now (the owner or something else edited it) refuses the write.
 */
export function writeRepos(file: string, c: RepoChange, o: { expectStamp?: string } = {}): RepoWrite {
  const bad = valueProblem(c);
  if (bad) return { ok: false, reason: bad };
  const stamp = stampOf(file);
  if (o.expectStamp !== undefined && stamp !== o.expectStamp)
    return { ok: false, reason: "repos.yaml changed since the card was made: ask again" };
  let text = "";
  let mode = 0o600;
  if (stamp !== "missing") {
    text = readFileSync(file, "utf8");
    mode = statSync(file).mode & 0o777;
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    return { ok: false, reason: `repos.yaml doesn't parse: ${doc.errors[0]?.message}` };
  if (doc.contents === null) (doc as { contents: unknown }).contents = doc.createNode({});
  if (!isMap(doc.contents)) return { ok: false, reason: "repos.yaml isn't a mapping" };
  const before = (doc.toJS() ?? {}) as Record<string, unknown>;
  if (!RepoRegistry.safeParse(before).success)
    return { ok: false, reason: "repos.yaml is invalid now: fix it first" };
  const list = doc.get("repos", true);
  const index = (id: string) =>
    isSeq(list) ? list.items.findIndex((it) => isMap(it) && it.get("id") === id) : -1;
  switch (c.op) {
    case "add": {
      if (index(c.entry.id) >= 0) return { ok: false, reason: `repo ${c.entry.id} exists already` };
      const node = doc.createNode({ ...c.entry });
      if (isSeq(list)) list.add(node);
      else doc.set("repos", doc.createNode([node]));
      break;
    }
    case "remote":
    case "remove":
    case "rename": {
      const i = index(c.id);
      if (i < 0) return { ok: false, reason: `repo ${c.id} isn't in repos.yaml` };
      if (c.op === "remote") doc.setIn(["repos", i, "remote"], c.remote);
      else if (c.op === "rename") doc.setIn(["repos", i, "name"], c.name);
      else doc.deleteIn(["repos", i]);
      break;
    }
  }
  const out = doc.toString();
  const want = expected(before, c);
  let reparsed: unknown;
  try {
    reparsed = parse(out) ?? {};
  } catch (err) {
    return { ok: false, reason: `the result doesn't parse: ${(err as Error).message}` };
  }
  if (!isDeepStrictEqual(reparsed, want))
    return { ok: false, reason: "the edit would change more than intended" };
  const checked = RepoRegistry.safeParse(reparsed);
  if (!checked.success) {
    const i = checked.error.issues[0];
    return { ok: false, reason: `${i?.path.join(".") || "repos"}: ${i?.message ?? "invalid"}` };
  }
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      fchmodSync(fd, mode);
      writeSync(fd, out);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Compare and swap: nothing else wrote the file while this edit was made.
    if (stampOf(file) !== stamp) {
      unlinkSync(tmp);
      return { ok: false, reason: "repos.yaml changed while it was being written: ask again" };
    }
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    return { ok: false, reason: `repos.yaml couldn't be written: ${(err as Error).message}` };
  }
  // Read back: exactly what was meant, else the old file goes back.
  let back: unknown;
  try {
    back = parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    back = undefined;
  }
  if (!isDeepStrictEqual(back, want)) {
    restore(file, text, mode, stamp === "missing");
    return { ok: false, reason: "repos.yaml read back differently: the old file was put back" };
  }
  return { ok: true, stamp: stampOf(file) };
}

function restore(file: string, text: string, mode: number, wasMissing: boolean): void {
  if (wasMissing) {
    try {
      unlinkSync(file);
    } catch {}
    return;
  }
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.restore.tmp`);
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}
