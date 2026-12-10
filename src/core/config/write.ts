// fushid's own writes to the persona's YAML files (T7, T18): the ACL (`/fushi allow`, `mode`, `kind`,
// `ignore`, `alert-source`, the setup card) and config.yaml (`sessions.internalHosts` from a host card,
// `voice.on` and `voice.stickers` from `/fushi voice` and `/fushi stickers`). Each write re-reads the file,
// edits the YAML document in place (comments and order kept), checks the result against the file's schema
// and replaces the file atomically (a temp file in the same folder, fsynced, renamed over it, the file's
// mode kept). Nothing is written when the result would be invalid: the error names the field. The ACL's
// hot reload (AclSource, ./load.ts) picks the new file up at the next event by its changed stamp.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Document, isMap, isSeq, parseDocument } from "yaml";
import type { z } from "zod";
import { stampOf } from "./load.ts";
import { type Acl, type AclChat, aclSchema, CHAT_HANDLE, PersonaConfig } from "./schema.ts";
import { ACL_FILE, CONFIG_FILE, type VersionedFile, versionProblem } from "./version.ts";

/** A write refused before anything changed: the file stays as it was. */
export class ConfigWriteRefused extends Error {
  override name = "ConfigWriteRefused";
}

type Schema<T> = {
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: z.ZodError };
};

/**
 * Re-reads `file`, applies `edit` to its YAML document, validates the result with `schema` and writes it
 * atomically. `edit` returns false for a change that changes nothing: then nothing is written. Returns the
 * parsed result (before and after). With `version` (config.yaml, acl.yaml), a file whose `schemaVersion`
 * this code doesn't read is refused as it is, by name: nothing is written into a newer release's file.
 */
export function editYamlFile<T>(
  file: string,
  schema: Schema<T>,
  edit: (doc: Document, current: T | undefined) => boolean,
  options: { required?: boolean; version?: VersionedFile } = {},
): { before: T | undefined; after: T; changed: boolean } {
  let text = "";
  let mode = 0o600;
  try {
    text = readFileSync(file, "utf8");
    mode = statSync(file).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    if (options.required) throw new ConfigWriteRefused(`${basename(file)} is missing`);
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new ConfigWriteRefused(`cannot parse ${basename(file)}: ${doc.errors[0]?.message}`);
  if (doc.contents === null) (doc as { contents: unknown }).contents = doc.createNode({});
  if (!isMap(doc.contents)) throw new ConfigWriteRefused(`${basename(file)} is not a mapping`);
  const problem = options.version ? versionProblem(doc.toJS(), options.version) : undefined;
  if (problem) throw new ConfigWriteRefused(problem);
  const was = schema.safeParse(doc.toJS());
  const before = was.success ? was.data : undefined;
  if (!edit(doc, before)) {
    if (!before) throw new ConfigWriteRefused(`${basename(file)} is invalid now`);
    return { before, after: before, changed: false };
  }
  const parsed = schema.safeParse(doc.toJS());
  if (!parsed.success) throw new ConfigWriteRefused(issueLine(parsed.error));
  writeFileAtomic(file, doc.toString(), mode);
  return { before, after: parsed.data, changed: true };
}

/**
 * Replaces `file` with `text` atomically: a temp file in the same folder, created with mode `mode` exactly,
 * fsynced, then renamed over it. With `unchangedSince` (the file's stamp when it was read), a file written
 * by anything else meanwhile refuses the rename (ConfigWriteRefused). A failure leaves the old file and no
 * temp file.
 */
export function writeFileAtomic(
  file: string,
  text: string | Buffer,
  mode: number,
  o: { unchangedSince?: string } = {},
): void {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      // The old file's mode exactly: `open`'s mode passes through the umask (077 in a coding sandbox).
      fchmodSync(fd, mode);
      if (typeof text === "string") writeSync(fd, text);
      else writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (o.unchangedSince !== undefined && stampOf(file) !== o.unchangedSince)
      throw new ConfigWriteRefused(`${basename(file)} changed while it was being written`);
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/** Backups of one kind kept beside a file. */
export const KEEP_BACKUPS = 10;

/**
 * `<file>.pre-<tag>-20261128T101500Z.bak`, beside the file; `hidden`, a dot-file
 * (`.<name>.pre-<tag>-….bak`: in a pack's source folder, where the loader and every pack hash leave
 * dot-files out, so a backup never becomes part of the pack).
 */
export function backupName(file: string, tag: string, now: Date, hidden = false): string {
  const ts = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return join(dirname(file), `${hidden ? "." : ""}${basename(file)}.pre-${tag}-${ts}.bak`);
}

/**
 * Writes `text` (the file as read) as a backup beside it with the file's mode, never over another backup
 * (`-1`, `-2`… within one second); the oldest of this tag beyond KEEP_BACKUPS go. Returns its path.
 */
export function writeBackupBeside(
  file: string,
  text: string | Buffer,
  mode: number,
  tag: string,
  now: Date,
  o: { hidden?: boolean } = {},
): string {
  const first = backupName(file, tag, now, o.hidden);
  let backup = first;
  for (let i = 1; existsSync(backup); i++) backup = first.replace(/\.bak$/, `-${i}.bak`);
  writeFileSync(backup, text, { flag: "wx", mode });
  const prefix = `${o.hidden ? "." : ""}${basename(file)}.pre-${tag}-`;
  try {
    const old = readdirSync(dirname(file))
      .filter((n) => n.startsWith(prefix) && n.endsWith(".bak"))
      .sort()
      .reverse()
      .slice(KEEP_BACKUPS);
    for (const n of old) unlinkSync(join(dirname(file), n));
  } catch {}
  return backup;
}

/** `alertSources.0.chats.0: chat not in the allowlist`: the first issue, by its path. */
export function issueLine(error: z.ZodError): string {
  const i = error.issues[0];
  if (!i) return "invalid";
  return i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message;
}

// ─── the ACL ──────────────────────────────────────────────────────────────────

/** One change the owner made to the ACL. */
export type AclChange =
  | {
      /** Allow a group (or change an allowed one's kind): `mode: mention`, `answer: everyone` when new. */
      op: "allow";
      chatId: string;
      kind: "team" | "oncall";
      /** The group's name: a new entry gets a short name made from it (T14), when it has Latin letters. */
      name?: string;
    }
  | {
      /** Sets or renames a chat's short name (T14, `/fushi name`); `undefined` removes it. */
      op: "name";
      chatId: string;
      handle: string | undefined;
    }
  | { op: "kind"; chatId: string; kind: "team" | "oncall" }
  | { op: "mode"; chatId: string; mode: "mention" | "active" | "post_only" }
  | { op: "answer"; chatId: string; answer: "everyone" | string[] }
  | { op: "remove"; chatId: string }
  /** User-level data in the chat (skills and packs): `userLevel: allowed`, or removed. */
  | { op: "user_level"; chatId: string; on: boolean }
  | { op: "alert_add"; botId: string; chats: string[] | "all" }
  | { op: "alert_remove"; botId: string };

export interface AclWriteResult {
  before: Acl | undefined;
  after: Acl;
  changed: boolean;
}

/** Applies `change` to the ACL file (validated with the ACL schema for `adapters`); throws ConfigWriteRefused. */
export function writeAcl(file: string, change: AclChange, adapters: readonly string[]): AclWriteResult {
  return editYamlFile(file, aclSchema(adapters), (doc, acl) => applyAcl(doc, acl, change), {
    required: true,
    version: ACL_FILE,
  });
}

function chatIndex(doc: Document, chatId: string): number {
  const seq = doc.get("chats", true);
  if (!isSeq(seq)) return -1;
  return seq.items.findIndex((it) => isMap(it) && it.get("id") === chatId);
}

function applyAcl(doc: Document, acl: Acl | undefined, c: AclChange): boolean {
  if (!acl) throw new ConfigWriteRefused("the ACL file is invalid now: fix it first");
  const chat = "chatId" in c ? acl.chats.find((x) => x.id === c.chatId) : undefined;
  const i = "chatId" in c ? chatIndex(doc, c.chatId) : -1;
  switch (c.op) {
    case "allow": {
      if (chat) {
        if (chat.kind === c.kind) return false;
        doc.setIn(["chats", i, "kind"], c.kind);
        return true;
      }
      const entry: Record<string, unknown> = {
        id: c.chatId,
        kind: c.kind,
        mode: "mention",
        answer: "everyone",
      };
      const handle = c.name
        ? handleFrom(c.name, new Set(acl.chats.map((x) => x.handle).filter((h) => h !== undefined)))
        : undefined;
      if (handle) entry.handle = handle;
      const seq = doc.get("chats", true);
      if (isSeq(seq)) seq.add(doc.createNode(entry));
      else doc.set("chats", doc.createNode([entry]));
      return true;
    }
    case "name": {
      if (!chat) throw new ConfigWriteRefused("that group isn't allowed: `/fushi allow` it first");
      if (chat.handle === c.handle) return false;
      if (c.handle !== undefined) {
        if (!CHAT_HANDLE.test(c.handle))
          throw new ConfigWriteRefused(
            "a short name is lowercase letters, digits and hyphens, starting with a letter (2–40 characters)",
          );
        const other = acl.chats.find((x) => x.handle === c.handle && x.id !== c.chatId);
        if (other) throw new ConfigWriteRefused(`\`${c.handle}\` is another group's short name`);
        doc.setIn(["chats", i, "handle"], c.handle);
      } else doc.deleteIn(["chats", i, "handle"]);
      return true;
    }
    case "kind":
      if (!chat) throw new ConfigWriteRefused("that group isn't allowed: `/fushi allow` it first");
      if (chat.kind === c.kind) return false;
      doc.setIn(["chats", i, "kind"], c.kind);
      return true;
    case "mode":
      if (!chat) throw new ConfigWriteRefused("that group isn't allowed: `/fushi allow` it first");
      if (chat.mode === c.mode) return false;
      doc.setIn(["chats", i, "mode"], c.mode);
      // post_only answers no one; back from it, everyone (the schema refuses `answer` on post_only).
      if (c.mode === "post_only") doc.deleteIn(["chats", i, "answer"]);
      else if (chat.mode === "post_only") doc.setIn(["chats", i, "answer"], "everyone");
      return true;
    case "answer": {
      if (!chat) throw new ConfigWriteRefused("that group isn't allowed: `/fushi allow` it first");
      if (chat.mode === "post_only")
        throw new ConfigWriteRefused("a post_only group answers no one: `/fushi mode <chat> mention` first");
      if (JSON.stringify(chat.answer) === JSON.stringify(c.answer)) return false;
      doc.setIn(["chats", i, "answer"], c.answer === "everyone" ? "everyone" : doc.createNode(c.answer));
      return true;
    }
    case "user_level": {
      if (!chat) throw new ConfigWriteRefused("that group isn't allowed: `/fushi allow` it first");
      if (c.on && chat.allowExternalMembers)
        throw new ConfigWriteRefused("user-level data is never allowed in a group with outside members");
      if ((chat.userLevel === "allowed") === c.on) return false;
      if (c.on) doc.setIn(["chats", i, "userLevel"], "allowed");
      else doc.deleteIn(["chats", i, "userLevel"]);
      return true;
    }
    case "remove": {
      if (!chat) return false;
      doc.deleteIn(["chats", i]);
      // An alert source read only there goes too; one read in more chats keeps the others.
      const sources = doc.get("alertSources", true);
      if (isSeq(sources)) {
        for (let j = sources.items.length - 1; j >= 0; j--) {
          const s = acl.alertSources.find(
            (x) => x.id === (sources.items[j] as { get?: (k: string) => unknown })?.get?.("id"),
          );
          if (!s || s.chats === "all" || !s.chats.includes(c.chatId)) continue;
          const rest = s.chats.filter((x) => x !== c.chatId);
          if (rest.length === 0) doc.deleteIn(["alertSources", j]);
          else doc.setIn(["alertSources", j, "chats"], doc.createNode(rest));
        }
      }
      return true;
    }
    case "alert_add": {
      const j = acl.alertSources.findIndex((s) => s.id === c.botId);
      const s = acl.alertSources[j];
      if (!s) {
        const entry = { id: c.botId, chats: c.chats };
        const seq = doc.get("alertSources", true);
        if (isSeq(seq)) seq.add(doc.createNode(entry));
        else doc.set("alertSources", doc.createNode([entry]));
        return true;
      }
      if (s.chats === "all") return false;
      const merged = c.chats === "all" ? "all" : [...new Set([...s.chats, ...c.chats])];
      if (merged !== "all" && merged.length === s.chats.length) return false;
      doc.setIn(["alertSources", j, "chats"], merged === "all" ? "all" : doc.createNode(merged));
      return true;
    }
    case "alert_remove": {
      const j = acl.alertSources.findIndex((s) => s.id === c.botId);
      if (j < 0) return false;
      doc.deleteIn(["alertSources", j]);
      return true;
    }
  }
}

/** The chat's ACL entry, for audit rows (`before`, `after`): undefined when not allowed. */
export function aclEntry(acl: Acl | undefined, chatId: string): AclChat | undefined {
  return acl?.chats.find((c) => c.id === chatId);
}

// ─── config.yaml ──────────────────────────────────────────────────────────────

/** Sets one key path of config.yaml (e.g. `["voice", "on"]`), validated with the persona config schema. */
export function setPersonaConfig(
  file: string,
  path: readonly string[],
  value: unknown,
): { before: PersonaConfig | undefined; after: PersonaConfig; changed: boolean } {
  return editYamlFile(
    file,
    PersonaConfig,
    (doc) => {
      if (JSON.stringify(doc.getIn(path)) === JSON.stringify(value)) return false;
      doc.setIn(path, value);
      return true;
    },
    { version: CONFIG_FILE },
  );
}

/** Adds one entry to a list in config.yaml (`sessions.hostKinds.private`); false when already listed. */
export function addPersonaConfigItem(
  file: string,
  path: readonly string[],
  item: string,
): { added: boolean; after: PersonaConfig } {
  const r = editYamlFile(
    file,
    PersonaConfig,
    (doc) => {
      if (listItems(doc, path).includes(item)) return false;
      appendItem(doc, path, item);
      return true;
    },
    { version: CONFIG_FILE },
  );
  return { added: r.changed, after: r.after };
}

/**
 * Adds a host to the internal hosts in config.yaml, under the key the file already has: the old
 * `sessions.companyHosts` while the file has it (never `sessions.internalHosts` beside it, which a rollback
 * to a release that knows only the old name would refuse), else `sessions.internalHosts`. False when either
 * key lists it already, so it is never listed twice.
 */
export function addInternalHostItem(
  file: string,
  host: string,
): { added: boolean; key: "internalHosts" | "companyHosts"; after: PersonaConfig } {
  let key: "internalHosts" | "companyHosts" = "internalHosts";
  const r = editYamlFile(
    file,
    PersonaConfig,
    (doc) => {
      const a = addInternalHost(doc, host);
      key = a.key;
      return a.added;
    },
    { version: CONFIG_FILE },
  );
  return { added: r.changed, key, after: r.after };
}

/**
 * Adds a host to config.yaml's internal hosts in a parsed document, under the key the file already has (see
 * `addInternalHostItem`); not added when either key lists it already.
 */
export function addInternalHost(
  doc: Document,
  host: string,
): { added: boolean; key: "internalHosts" | "companyHosts" } {
  const key = doc.hasIn(["sessions", "companyHosts"]) ? "companyHosts" : "internalHosts";
  const listed = [
    ...listItems(doc, ["sessions", "internalHosts"]),
    ...listItems(doc, ["sessions", "companyHosts"]),
  ];
  if (listed.includes(host)) return { added: false, key };
  appendItem(doc, ["sessions", key], host);
  return { added: true, key };
}

function listItems(doc: Document, path: readonly string[]): unknown[] {
  const seq = doc.getIn(path, true);
  return isSeq(seq) ? (seq.toJSON() as unknown[]) : [];
}

function appendItem(doc: Document, path: readonly string[], item: string): void {
  const seq = doc.getIn(path, true);
  if (isSeq(seq)) seq.add(doc.createNode(item));
  else if (seq === undefined) doc.setIn(path, doc.createNode([item]));
  else throw new ConfigWriteRefused(`${path.join(".")} is not a list`);
}

/**
 * A chat's short name made from its group name (T14, Q5): lowercase Latin letters and digits, other runs as
 * one hyphen, at most 40 characters, starting with a letter; `-2`, `-3`… when taken. Undefined when the
 * name has no Latin letters (the owner names it with `/fushi name`).
 */
export function handleFrom(name: string, taken: ReadonlySet<string>): string | undefined {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (!CHAT_HANDLE.test(base)) return undefined;
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const h = `${base.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(h)) return h;
  }
  return undefined;
}
