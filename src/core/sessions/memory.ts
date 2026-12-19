// Persona memory (T7, design §13): plain markdown in Claude Code's memory format, an index file
// (`MEMORY.md`) plus one file per fact, `style` entries under `style/`. `remember` (owner sessions only) is
// the only way in: the folder is write-denied in every session's sandbox and permission rules. Every write
// is recorded in `memory_writes` with its diff. From a session that has read outside content a `remember`
// becomes a `memory_write` approval instead of a write, and fushid writes the recorded fact once the owner
// approves. Group sessions see only the `style` entries, put into their prompt by fushid.
//
// Owner sessions also get `forget`, `undo` and `tidy`, run only on the owner's own instruction in the
// owner's DM (`OwnerTurn`), and in a session marked by outside content only when that message explicitly
// asks for it. Every change is a set of `memory_writes` rows; rows written together carry a
// `# change: c<N>` header in their diff (N is the change's first row), so `undo` reverts a whole change,
// a tidy batch included, from the recorded diffs. A tidy batch is only proposed by the tool: fushid applies
// it when the owner's next message in the session approves it (`decideTidy`).
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { error, type MemoryFact } from "../../../protocol/v1.ts";
import {
  type Approvals,
  type MemoryScope,
  type MemoryWriteAction,
  memoryWriteAction,
} from "../approvals/index.ts";
import type { AuditLog } from "../audit/index.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import { visible } from "../packs/visible.ts";
import type { Keyed } from "../protocol/page.ts";
import { HandlerError } from "../protocol/server.ts";
import type { Db } from "../registry/index.ts";
import type { Secrets } from "../secrets/file.ts";

export type MemoryType = "style" | "other";

const INDEX = "MEMORY.md";
const FACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TITLE_MAX = 120;
const TEXT_MAX = 4000;
/** More entries than this and `remember` tells the session it may suggest a tidy-up (never run one). */
export const TIDY_SUGGEST_AT = 40;

export interface MemoryOptions {
  db: Db;
  /** The persona's memory folder, `personas/<persona>/memory/`. */
  dir: string;
  approvals: Approvals;
  repos?: () => readonly ResolvedRepo[];
  secrets: () => Secrets;
  /** People's display names fushid has seen (best effort): a style entry naming one is refused. */
  knownNames?: () => readonly string[];
  styleMaxChars?: number;
  /** Adapter prefixes of internal IDs (user identifiers): the names in fushid's module map. */
  adapters: readonly string[];
  audit?: Pick<AuditLog, "write">;
  now?: () => Date;
  /** The session that asked hears the outcome of its `memory_write` approval in its next turn. */
  onApprovalOutcome?: (sessionId: string, note: string) => void;
  /** Entries above which `remember` hints that a tidy-up could be suggested (default `TIDY_SUGGEST_AT`). */
  tidySuggestAt?: number;
  /**
   * How a card masks secrets (the approval store's redactor): held repo memory the card would mask is
   * dropped, never shown cut (clean writers step 4).
   */
  redact?: (text: string) => string;
}

export interface RememberInput {
  type?: string | undefined;
  title?: string | undefined;
  text?: string | undefined;
}

export interface Asker {
  sessionId: string;
  chatId: string;
  /** The session's outside-content mark. */
  outside: boolean;
}

/**
 * The turn a `forget`, `undo` or `tidy` call runs in. Set by the session manager from the running turn,
 * never from the model's arguments.
 */
export interface OwnerTurn extends Asker {
  /**
   * The turn's last message is the verified owner's own, in the owner's DM: read from the reply path's
   * `ownerInstruction` (never an alert or someone else's text), in a DM.
   */
  ownerInDm: boolean;
  /** That message's text: in a marked session it must ask for the tool explicitly. */
  text: string;
  /**
   * The people that message @mentions, each with the `@name` its text shows (the platform's mention list,
   * by position): a person argument `@name` resolves to exactly that person.
   */
  mentions?: ReadonlyArray<{ name: string; id: string }>;
  /** The session's mark now, kept with what it writes (safeguards §4): its first source, or "" clean. */
  mark?: string;
}

export type OwnerTool = "forget" | "undo" | "tidy";

/** What an explicit ask for each tool says, in the owner's message (English or Chinese). */
const ASKS: Record<OwnerTool, RegExp> = {
  forget: /\b(forget|remove|delete|drop|erase)\b|忘|删/i,
  undo: /\b(undo|revert|restore|roll\s?back|put\s+(it\s+)?back)\b|撤销|撤回|恢复/i,
  tidy: /\b(tidy|clean\s?-?up|dedupe|de-?duplicate|merge|consolidate|reorgani[sz]e)\b|整理|清理|合并/i,
};

/** The owner's reply that applies a proposed tidy batch: "yes" or "apply", nothing more. */
const APPROVES =
  /^\s*(yes|y|apply|apply it|yes,?\s*apply(\s+it)?|ok,?\s*apply(\s+it)?|是|好|应用)\s*[.!。！]*\s*$/i;

/**
 * Whether the owner asked for `tool` in this turn: the turn's last message is the owner's own in the
 * owner's DM and, when the session has read outside content, it asks for the tool explicitly. A reason
 * to refuse, or nothing.
 */
export function ownerAsked(tool: OwnerTool, turn: OwnerTurn): string | undefined {
  if (!turn.ownerInDm)
    return `${tool} runs only on the owner's own instruction in the owner's DM, in this turn`;
  if (turn.outside && !ASKS[tool].test(turn.text))
    return `this session has read outside content: ${tool} runs only when the owner's own message explicitly asks for it`;
  return undefined;
}

export type RememberResult =
  | {
      ok: true;
      written: true;
      scope: "persona";
      factId: string;
      type: MemoryType;
      text: string;
      /** Set when persona memory holds more entries than the tidy threshold: suggest a tidy-up. */
      entries?: number;
    }
  | { ok: true; written: false; approvalId: string; factId: string }
  | { ok: false; reason: string };

export interface StoredFact {
  factId: string;
  type: MemoryType;
  title: string;
  text: string;
  file: string;
}

export type FactRef = Pick<StoredFact, "factId" | "type" | "title" | "text">;

export type ForgetResult =
  | { ok: true; changeId: string; fact: FactRef }
  | { ok: false; reason: string; candidates?: FactRef[] };

export type UndoResult =
  | { ok: true; changeId: string; undid: string; lines: string[] }
  | { ok: false; reason: string };

/** One change of a tidy batch, as the model proposes it. */
export interface TidyChange {
  op?: string | undefined;
  ids?: string[] | undefined;
  type?: string | undefined;
  title?: string | undefined;
  text?: string | undefined;
  reason?: string | undefined;
}

export type TidyResult =
  | { ok: true; proposed: false; facts: FactRef[] }
  | { ok: true; proposed: true; proposalId: string; lines: string[]; diff: string }
  | { ok: false; reason: string };

/** One fact file's whole content before and after a change; `""` is no file. */
interface FileChange {
  factId: string;
  before: string;
  after: string;
}

interface TidyProposal {
  proposalId: string;
  changes: FileChange[];
  lines: string[];
}

/** One persona `memory_writes` row with its diff read back. */
interface WriteRow {
  writeId: number;
  factId: string;
  change: string;
  undoes?: string;
  before: string;
  after: string;
}

export class PersonaMemory {
  readonly #o: MemoryOptions;
  readonly #now: () => Date;
  /** Tidy batches waiting for the owner's next message, by session (lost on a restart: nothing applied). */
  readonly #proposals = new Map<string, TidyProposal>();
  #proposalSeq = 0;

  constructor(options: MemoryOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  /** Checks an entry; a reason the model can act on, or nothing. */
  check(input: RememberInput): string | undefined {
    if (input.type !== "style" && input.type !== "other") return "type is required: style or other";
    const title = (input.title ?? "").trim();
    const text = (input.text ?? "").trim();
    if (title === "") return "title is required: the entry's line in the memory index";
    if (title.length > TITLE_MAX) return `title is longer than ${TITLE_MAX} characters`;
    if (text === "") return "text is required";
    if (text.length > TEXT_MAX) return `text is longer than ${TEXT_MAX} characters`;
    const both = `${title}\n${text}`;
    const ids = internalIdPattern(this.#o.adapters);
    if (ids.test(both) || EMAIL.test(both)) return "memory holds no user identifiers (internal IDs, emails)";
    for (const v of this.#o.secrets().values()) {
      if (v.length >= 6 && both.includes(v)) return "memory holds no secrets";
    }
    if (input.type === "style") {
      const max = this.#o.styleMaxChars ?? 300;
      if (text.length > max) return `a style entry is at most ${max} characters`;
      if (MENTION.test(both) || URL_RE.test(both) || DIGITS.test(both)) {
        return "style entries hold no names, IDs, mentions, links or numbers; save it as `other`";
      }
      const lower = both.toLowerCase();
      for (const name of this.#o.knownNames?.() ?? []) {
        const n = name.trim().toLowerCase();
        if (
          n.length >= 2 &&
          new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(n)}($|[^\\p{L}\\p{N}])`, "u").test(lower)
        ) {
          return "style entries hold no names; save it as `other`";
        }
      }
    }
    return undefined;
  }

  /** `remember` from an owner session: writes now, or from a marked session asks the owner first. */
  remember(input: RememberInput, asker: Asker): RememberResult {
    const reason = this.check(input);
    if (reason) return { ok: false, reason };
    const type = input.type as MemoryType;
    const title = (input.title ?? "").trim();
    const text = (input.text ?? "").trim();
    const existing = this.#findByTitle(title, type);
    const factId = existing?.factId ?? this.#newId(title);
    const action = memoryWriteAction({
      scope: "persona",
      factId,
      op: existing ? "update" : "create",
      text,
      type,
      title,
    });
    if (asker.outside) {
      const { approval, outcome } = this.#o.approvals.request({
        kind: "memory_write",
        sessionId: asker.sessionId,
        chatId: asker.chatId,
        reason: "remember from a session that has read outside content",
        action,
        outsideContent: true,
      });
      void outcome.then((o) => {
        if (o.status !== "approved") {
          this.#o.onApprovalOutcome?.(
            asker.sessionId,
            `${approval.approvalId} (remember "${title}") was ${o.status}: not remembered.`,
          );
          return;
        }
        try {
          // The fact keeps its author's mark (safeguards §4): a session that recalls it takes the mark.
          this.write(action, asker.sessionId, true, true);
          this.#o.approvals.ran(approval.approvalId, asker.sessionId, "succeeded");
          this.#o.onApprovalOutcome?.(
            asker.sessionId,
            `${approval.approvalId} was approved: remembered "${title}".`,
          );
        } catch (err) {
          this.#o.approvals.ran(approval.approvalId, asker.sessionId, "failed", (err as Error).message);
        }
      });
      return { ok: true, written: false, approvalId: approval.approvalId, factId };
    }
    this.write(action, asker.sessionId, false, false);
    const entries = this.facts().length;
    return {
      ok: true,
      written: true,
      scope: "persona",
      factId,
      type,
      text,
      ...(entries > (this.#o.tidySuggestAt ?? TIDY_SUGGEST_AT) ? { entries } : {}),
    };
  }

  /** Writes exactly the recorded fact (a `remember`, or an approved `memory_write`), with its diff. */
  write(
    action: MemoryWriteAction,
    sessionId: string | undefined,
    ownerConfirmed: boolean,
    /** The author session's mark at the write (migration 21, safeguards §4); undefined: no session's. */
    authorOutside?: boolean,
  ): void {
    if (action.scope !== "persona") throw new Error("remember writes persona memory only");
    if (!FACT_ID.test(action.factId)) throw new Error(`bad fact id ${action.factId}`);
    const type = action.type ?? "other";
    const file = this.#file(action.factId, type);
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    const after = factContent(action.title ?? action.factId, type, action.text);
    atomicWrite(file, after);
    // The same ID can't live under both types.
    const other = this.#file(action.factId, type === "style" ? "other" : "style");
    if (existsSync(other)) rmSync(other);
    this.#writeIndex();
    this.#record(
      "persona",
      action.factId,
      before === "" ? "create" : "update",
      diff(before, after),
      sessionId,
      ownerConfirmed,
      sessionId ?? "fushid",
      this.#now(),
      authorOutside,
    );
  }

  /** `recall`: facts whose title or text holds every word of `query` (all facts without one), newest first. */
  recall(query: string | undefined, limit = 10): StoredFact[] {
    const words = (query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    return this.facts()
      .filter((f) => words.every((w) => `${f.title}\n${f.text}`.toLowerCase().includes(w)))
      .slice(0, limit);
  }

  /** Every `style` entry's text, for every session's prompt. Never an `other` entry. */
  styleEntries(): string[] {
    return this.facts()
      .filter((f) => f.type === "style")
      .map((f) => f.text);
  }

  facts(): StoredFact[] {
    const out: StoredFact[] = [];
    for (const [type, dir] of [
      ["other", this.#o.dir],
      ["style", join(this.#o.dir, "style")],
    ] as const) {
      for (const name of listMd(dir)) {
        const file = join(dir, name);
        const parsed = parseFact(readFileSync(file, "utf8"));
        out.push({ factId: name.slice(0, -3), type, title: parsed.title, text: parsed.text, file });
      }
    }
    return out.sort((a, b) => mtime(b.file) - mtime(a.file) || a.factId.localeCompare(b.factId));
  }

  // ---- MemoryControl (console `memory.*`) ----

  list(scope: string | undefined, after: string | undefined, limit: number): Keyed<MemoryFact>[] {
    const scopes: MemoryScope[] =
      scope === undefined ? ["persona", ...this.#repoScopes()] : [this.#scope(scope)];
    const all: Keyed<MemoryFact>[] = [];
    for (const s of scopes) {
      for (const f of this.#scopeFacts(s)) {
        all.push({
          item: {
            scope: s,
            factId: f.factId,
            title: f.title,
            updatedAt: new Date(mtime(f.file)).toISOString(),
            bytes: Buffer.byteLength(f.text),
          },
          key: `${s}\u0000${f.factId}`,
        });
      }
    }
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return all.filter((k) => after === undefined || k.key > after).slice(0, limit);
  }

  show(scope: string, factId: string): MemoryFact & { text: string } {
    const s = this.#scope(scope);
    const f = this.#scopeFacts(s).find((x) => x.factId === factId);
    if (!f) throw new HandlerError(error("not_found", `no fact ${factId} in ${s}`));
    return {
      scope: s,
      factId,
      title: f.title,
      updatedAt: new Date(mtime(f.file)).toISOString(),
      bytes: Buffer.byteLength(f.text),
      text: f.text,
    };
  }

  forget(scope: string, factId: string, actor: string): { forgottenAt: string } {
    const s = this.#scope(scope);
    const f = this.#scopeFacts(s).find((x) => x.factId === factId);
    if (!f) throw new HandlerError(error("not_found", `no fact ${factId} in ${s}`));
    const at = this.#now();
    if (s === "persona") {
      this.#apply([{ factId, before: readFileSync(f.file, "utf8"), after: "" }], {
        ownerConfirmed: true,
        actor,
        at,
      });
      return { forgottenAt: at.toISOString() };
    }
    const before = readFileSync(f.file, "utf8");
    rmSync(f.file);
    this.#record(s, factId, "forget", diff(before, ""), undefined, true, actor, at);
    // Claude Code loads the repo memory's index into every coding session: its line for this note goes too,
    // or sessions keep reading the advice (live: a forgotten workaround stayed in MEMORY.md).
    const index = join(dirname(f.file), "MEMORY.md");
    if (factId !== "MEMORY" && existsSync(index)) {
      const was = readFileSync(index, "utf8");
      const now = was
        .split("\n")
        .filter((l) => !l.includes(`](${factId}.md)`))
        .join("\n");
      if (now !== was) {
        atomicWrite(index, now);
        this.#record(s, "MEMORY", "update", diff(was, now), undefined, true, actor, at);
      }
    }
    return { forgottenAt: at.toISOString() };
  }

  // ---- forget, undo and tidy (owner sessions, on the owner's own instruction) ----

  /** `forget`: the entry the owner means, by id, title or a short description; candidates when unclear. */
  forgetEntry(which: string | undefined, turn: OwnerTurn): ForgetResult {
    const refused = ownerAsked("forget", turn);
    if (refused) return { ok: false, reason: refused };
    const want = (which ?? "").trim();
    if (want === "")
      return { ok: false, reason: "say which entry: its id, its title or a short description" };
    const found = this.#match(want);
    if (found.kind === "none") return { ok: false, reason: `nothing remembered matches "${want}"` };
    if (found.kind === "several")
      return {
        ok: false,
        reason: found.partial
          ? `no entry matches every word of "${want}"; these come close: ask the owner which one`
          : `several entries match "${want}": ask the owner which one`,
        candidates: found.facts.map(ref),
      };
    const f = found.fact;
    const changeId = this.#apply([{ factId: f.factId, before: readFileSync(f.file, "utf8"), after: "" }], {
      sessionId: turn.sessionId,
      ownerConfirmed: true,
    });
    return { ok: true, changeId, fact: ref(f) };
  }

  /**
   * `undo`: reverts one change of persona memory from its recorded diffs, as a new change: the last one
   * that is neither an undo nor undone yet, or the one `changeId` names. Refused when an entry it touched
   * has changed since (undo the later change first).
   */
  undo(changeId: string | undefined, turn: OwnerTurn): UndoResult {
    const refused = ownerAsked("undo", turn);
    if (refused) return { ok: false, reason: refused };
    const rows = this.#personaWrites();
    const changes = new Map<string, WriteRow[]>();
    for (const r of rows) changes.set(r.change, [...(changes.get(r.change) ?? []), r]);
    const undone = new Map<string, string>();
    for (const r of rows) if (r.undoes) undone.set(r.undoes, r.change);
    let target: string | undefined;
    const named = changeId?.trim();
    if (named) {
      if (!changes.has(named)) return { ok: false, reason: `no memory change ${named}` };
      const by = undone.get(named);
      if (by) return { ok: false, reason: `${named} was already undone by ${by}` };
      target = named;
    } else {
      target = [...changes.keys()].reverse().find((c) => !changes.get(c)?.[0]?.undoes && !undone.has(c));
      if (!target) return { ok: false, reason: "no memory change to undo" };
    }
    const own = changes.get(target) ?? [];
    // Per entry: what it was before the change, and what the change left.
    const facts = new Map<string, { before: string; after: string }>();
    for (const r of own) {
      const e = facts.get(r.factId);
      facts.set(r.factId, { before: e ? e.before : r.before, after: r.after });
    }
    const out: FileChange[] = [];
    const lines: string[] = [];
    for (const [factId, e] of facts) {
      const now = this.#current(factId);
      if (now !== e.after)
        return {
          ok: false,
          reason: `${factId} has changed since ${target}: undo the later change first`,
        };
      if (now === e.before) continue;
      out.push({ factId, before: now, after: e.before });
      const title = parseFact(e.before || e.after).title || factId;
      lines.push(
        e.before === "" ? `removed "${title}"` : now === "" ? `restored "${title}"` : `reverted "${title}"`,
      );
    }
    if (out.length === 0) return { ok: false, reason: `${target} changed nothing that can be undone` };
    const id = this.#apply(out, {
      sessionId: turn.sessionId,
      ownerConfirmed: true,
      header: [`# undoes: ${target}`],
    });
    this.#o.audit?.write({
      actor: turn.sessionId,
      kind: "memory.undo",
      decision: "undone",
      refs: { changeId: id, undoes: target, entries: out.length },
      at: this.#now(),
    });
    return { ok: true, changeId: id, undid: target, lines };
  }

  /**
   * `tidy`: without `changes`, every entry for the model to read; with them, a proposed batch (merges,
   * rewrites, removals) checked like `remember` and held for the owner. Nothing changes here: fushid
   * applies the batch when the owner's next message approves it (`decideTidy`).
   */
  tidy(changes: readonly TidyChange[] | undefined, turn: OwnerTurn): TidyResult {
    const refused = ownerAsked("tidy", turn);
    if (refused) return { ok: false, reason: refused };
    const facts = this.facts();
    if (changes === undefined || changes.length === 0)
      return { ok: true, proposed: false, facts: facts.map(ref) };
    const byId = new Map(facts.map((f) => [f.factId, f]));
    const used = new Set<string>();
    const out: FileChange[] = [];
    const lines: string[] = [];
    const results: Array<{ type: MemoryType; title: string; n: string }> = [];
    for (const [i, c] of changes.entries()) {
      const n = `change ${i + 1}`;
      const ids = (c.ids ?? []).map((x) => x.trim()).filter((x) => x !== "");
      if (ids.length === 0) return { ok: false, reason: `${n}: ids is required` };
      for (const id of ids) {
        if (!byId.has(id)) return { ok: false, reason: `${n}: no entry ${id}` };
        if (used.has(id)) return { ok: false, reason: `${n}: ${id} is already in another change` };
        used.add(id);
      }
      const src = ids.map((id) => byId.get(id) as StoredFact);
      const first = src[0] as StoredFact;
      if (c.op === "remove") {
        const why = (c.reason ?? "").trim();
        if (why === "") return { ok: false, reason: `${n}: say why it goes (reason)` };
        for (const f of src) {
          out.push({ factId: f.factId, before: readFileSync(f.file, "utf8"), after: "" });
          lines.push(`remove "${f.title}" (${f.type}, ${f.factId}): ${oneLine(why)}`);
        }
        continue;
      }
      if (c.op !== "merge" && c.op !== "rewrite")
        return { ok: false, reason: `${n}: op is merge, rewrite or remove` };
      if (c.op === "rewrite" && src.length !== 1)
        return { ok: false, reason: `${n}: a rewrite names one entry` };
      if (c.op === "merge" && src.length < 2)
        return { ok: false, reason: `${n}: a merge names two or more entries` };
      if (c.op === "merge" && (c.text ?? "").trim() === "")
        return { ok: false, reason: `${n}: a merge needs the merged entry's text` };
      const entry = {
        type: c.type ?? first.type,
        title: c.title ?? first.title,
        text: c.text ?? first.text,
      };
      const bad = this.check(entry);
      if (bad) return { ok: false, reason: `${n}: ${bad}` };
      const type = entry.type as MemoryType;
      const title = entry.title.trim();
      const text = entry.text.trim();
      const before = readFileSync(first.file, "utf8");
      const after = factContent(title, type, text);
      if (c.op === "rewrite" && after === before) return { ok: false, reason: `${n}: changes nothing` };
      results.push({ type, title, n });
      out.push({ factId: first.factId, before, after });
      for (const f of src.slice(1))
        out.push({ factId: f.factId, before: readFileSync(f.file, "utf8"), after: "" });
      lines.push(
        c.op === "merge"
          ? `merge ${src.map((f) => `"${f.title}"`).join(", ")} into "${title}" (${type}, ${first.factId})`
          : `rewrite "${first.title}" (${first.factId})${type !== first.type ? ` as ${type}` : ""}${title !== first.title ? `, titled "${title}"` : ""}`,
      );
    }
    for (const r of results) {
      const clash =
        facts.find(
          (f) => !used.has(f.factId) && f.type === r.type && f.title.toLowerCase() === r.title.toLowerCase(),
        ) ??
        results.find((x) => x !== r && x.type === r.type && x.title.toLowerCase() === r.title.toLowerCase());
      if (clash)
        return {
          ok: false,
          reason: `${r.n}: another ${r.type} entry is titled "${r.title}": merge it in too, or pick another title`,
        };
    }
    const proposalId = `t${++this.#proposalSeq}`;
    this.#proposals.set(turn.sessionId, { proposalId, changes: out, lines });
    this.#o.audit?.write({
      actor: turn.sessionId,
      kind: "memory.tidy",
      decision: "proposed",
      refs: { proposalId, entries: out.length },
      at: this.#now(),
    });
    const d = out.map((c) => `### ${c.factId}\n${diff(c.before, c.after)}`).join("\n\n");
    return { ok: true, proposed: true, proposalId, lines, diff: d };
  }

  /**
   * The owner's next message in a session holding a tidy proposal decides it: "yes" or "apply" from the
   * owner in the owner's DM applies the batch as one change; anything else drops it. A note for the turn,
   * or nothing when no proposal waits.
   * TODO(T10): switch to an approval card showing the batch and its diff, decided by its hash.
   */
  decideTidy(sessionId: string, reply: { fromOwner: boolean; text: string }): string | undefined {
    const p = this.#proposals.get(sessionId);
    if (!p) return undefined;
    this.#proposals.delete(sessionId);
    const audit = (decision: string, refs: Record<string, unknown> = {}) =>
      this.#o.audit?.write({
        actor: sessionId,
        kind: "memory.tidy",
        decision,
        refs: { proposalId: p.proposalId, ...refs },
        at: this.#now(),
      });
    if (!reply.fromOwner || !APPROVES.test(reply.text)) {
      audit("dropped");
      return `tidy proposal ${p.proposalId} was not applied: the owner's next message was not "yes" or "apply". Nothing changed; propose it again if the owner still wants it.`;
    }
    const stale = p.changes.find((c) => this.#current(c.factId) !== c.before);
    if (stale) {
      audit("stale", { factId: stale.factId });
      return `tidy proposal ${p.proposalId} was not applied: ${stale.factId} changed after it was proposed. Nothing changed.`;
    }
    const changeId = this.#apply(p.changes, {
      sessionId,
      ownerConfirmed: true,
      header: [`# tidy: ${p.proposalId}`],
    });
    audit("applied", { changeId, entries: p.changes.length });
    return `the owner approved tidy proposal ${p.proposalId}: applied as change ${changeId} (${p.lines.length} item${p.lines.length === 1 ? "" : "s"}; \`undo\` reverts it as one change). Tell the owner it is done.`;
  }

  /** Whether a tidy proposal waits for this session's next owner message. */
  pendingTidy(sessionId: string): string | undefined {
    return this.#proposals.get(sessionId)?.proposalId;
  }

  /** Writes fact files to the given contents as one change, each with its diff; the change's ID. */
  #apply(
    changes: readonly FileChange[],
    o: { sessionId?: string; ownerConfirmed: boolean; header?: string[]; actor?: string; at?: Date },
  ): string {
    const changeId = `c${this.#nextWriteId()}`;
    const header = [`# change: ${changeId}`, ...(o.header ?? [])];
    for (const c of changes) {
      const style = this.#file(c.factId, "style");
      const other = this.#file(c.factId, "other");
      if (c.after === "") {
        for (const f of [style, other]) if (existsSync(f)) rmSync(f);
      } else {
        const type = parseFact(c.after).type;
        atomicWrite(type === "style" ? style : other, c.after);
        const stray = type === "style" ? other : style;
        if (existsSync(stray)) rmSync(stray);
      }
      this.#record(
        "persona",
        c.factId,
        c.after === "" ? "forget" : c.before === "" ? "create" : "update",
        diff(c.before, c.after, header),
        o.sessionId,
        o.ownerConfirmed,
        o.actor ?? o.sessionId ?? "fushid",
        o.at ?? this.#now(),
      );
    }
    this.#writeIndex();
    return changeId;
  }

  /** A fact file's content as it is now, under either type; `""` when there is none. */
  #current(factId: string): string {
    for (const type of ["other", "style"] as const) {
      const f = this.#file(factId, type);
      if (existsSync(f)) return readFileSync(f, "utf8");
    }
    return "";
  }

  #nextWriteId(): number {
    const r = this.#o.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'memory_writes'").get() as
      | { seq: number }
      | undefined;
    return (r?.seq ?? 0) + 1;
  }

  /** Persona memory's writes, oldest first, with each one's change and diff read back. */
  #personaWrites(): WriteRow[] {
    const rows = this.#o.db
      .prepare("SELECT write_id, fact_id, diff FROM memory_writes WHERE scope = 'persona' ORDER BY write_id")
      .all() as Array<{ write_id: number; fact_id: string; diff: string }>;
    return rows.map((r) => {
      const p = parseDiff(r.diff);
      return {
        writeId: r.write_id,
        factId: r.fact_id,
        change: p.header.get("change") ?? `c${r.write_id}`,
        ...(p.header.has("undoes") ? { undoes: p.header.get("undoes") as string } : {}),
        before: p.before,
        after: p.after,
      };
    });
  }

  /** The entries `want` names: an id, a title, or every word of a short description (then any word). */
  #match(
    want: string,
  ):
    | { kind: "one"; fact: StoredFact }
    | { kind: "several"; facts: StoredFact[]; partial: boolean }
    | { kind: "none" } {
    const facts = this.facts();
    const lower = want.toLowerCase();
    const pick = (found: StoredFact[], partial = false) =>
      found.length === 1
        ? { kind: "one" as const, fact: found[0] as StoredFact }
        : found.length > 1
          ? { kind: "several" as const, facts: found.slice(0, 10), partial }
          : undefined;
    const byId = facts.filter((f) => f.factId === want);
    const byTitle = facts.filter((f) => f.title.toLowerCase() === lower);
    const r = pick(byId) ?? pick(byTitle);
    if (r) return r;
    const words = lower.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOPWORDS.has(w));
    if (words.length === 0) return { kind: "none" };
    const hay = (f: StoredFact) => `${f.factId}\n${f.title}\n${f.text}`.toLowerCase();
    const all = facts.filter((f) => words.every((w) => hay(f).includes(w)));
    const whole = pick(all);
    if (whole) return whole;
    const some = facts
      .map((f) => ({ f, n: words.filter((w) => hay(f).includes(w)).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .map((x) => x.f);
    // A partial match is never acted on: the owner picks.
    if (some.length === 0) return { kind: "none" };
    return { kind: "several", facts: some.slice(0, 10), partial: true };
  }

  /** A coding session changed a file in its repo memory (Write/Edit inside the folder): the diff only. */
  recordRepoWrite(repoId: string, factId: string, d: string, sessionId: string, outside?: boolean): void {
    this.#record(`repo:${repoId}`, factId, "update", d, sessionId, false, sessionId, this.#now(), outside);
  }

  /**
   * A coding turn's repo-memory changes (T12 G6, Q7), from the folder's snapshot at the turn's start and
   * its state at the end, however they were written (Write, Edit or Bash). Every change stays, recorded
   * with its diff and its author's mark (safeguards §2.7, §4: a marked session's change needs no card, and
   * a later coding session that reads it takes the mark). Returns one line per change for the owner's DM;
   * `asked` is always empty now.
   */
  repoTurnChanges(
    repoId: string,
    dir: string,
    before: ReadonlyMap<string, string>,
    asker: Asker,
  ): { changed: Array<{ name: string; added: number; removed: number }>; asked: string[] } {
    const after = snapshotDir(dir);
    const changed: Array<{ name: string; added: number; removed: number }> = [];
    const asked: string[] = [];
    const scope = `repo:${repoId}` as MemoryScope;
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      const was = before.get(name);
      const now = after.get(name);
      if (was === now) continue;
      const factId = name.replace(/\.md$/, "");
      const d = diff(was ?? "", now ?? "");
      const added = d.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
      const removed = d.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
      // Safeguards §2.7: no card, marked or not. Repo memory is read only by later coding sessions of this
      // repo, which hold no private data; the change carries its author's mark (§4), so a session that
      // starts with it takes the mark.
      this.#record(
        scope,
        factId,
        now === undefined ? "forget" : was === undefined ? "create" : "update",
        d,
        asker.sessionId,
        false,
        asker.sessionId,
        this.#now(),
        asker.outside,
      );
      changed.push({ name: factId, added, removed });
    }
    return { changed, asked };
  }

  /**
   * A marked coding session's repo-memory changes (clean writers step 4, owner decision 2026-12-19): what its
   * held copy (`heldDir`) holds now that `before` (the copy as its turn, or its process, began) didn't, put on
   * one card for the owner with each file's full new text. Nothing reaches FUSHI's repo memory folder
   * (`sharedDir`, which later sessions read) before the owner's tap. fushid reads the held copy only where
   * the session can't reach it (`withHeld`), and a held copy that is no plain folder any more is read not at
   * all. Approved: the files are written there as the card shows them, all or none (none when one changed
   * there since the card), as normal memory (owner-confirmed, no author mark). Denied, expired or
   * cancelled: dropped, and each held file still as shown goes back to the shared folder's version, so the
   * session sees it gone too. A session has at most one such card: a newer turn's changes replace it with one
   * card of everything not yet approved, from its older base. Changes too long for the card, or that its
   * masking would touch, are dropped the same way, only that turn's when an earlier card still waits.
   * Returns the changed files' names, and the card's approval or why there is none.
   */
  holdRepoChanges(
    repoId: string,
    sharedDir: string,
    heldDir: string,
    before: ReadonlyMap<string, string>,
    asker: Asker & { source?: string | undefined },
  ): { held: string[]; approvalId?: string; dropped?: string } {
    const pending = this.#held.get(asker.sessionId);
    const read = withHeld(heldDir, snapshotDir);
    if (!read.ok && "tampered" in read) {
      // The session put something else at its memory folder's path (a link out of it, a file): what it
      // points at is no session's to show or keep. Removed (`withHeld`), nothing read, and any card dropped.
      if (pending) {
        this.#held.delete(asker.sessionId);
        this.#o.approvals.supersede(pending.approvalId, "its memory folder was replaced", "fushid");
      }
      this.#o.audit?.write({
        actor: asker.sessionId,
        kind: "memory.held",
        decision: "dropped",
        reason: `the held folder was ${read.tampered}`,
        refs: { scope: `repo:${repoId}` },
      });
      return {
        held: [],
        dropped: `your memory folder was replaced by ${read.tampered}, so FUSHI read nothing in it and kept nothing`,
      };
    }
    const now = read.ok ? read.value : new Map<string, string>();
    const shared = plainDir(sharedDir) ? snapshotDir(sharedDir) : new Map<string, string>();
    const base = pending?.base ?? before;
    const files = heldDiff(base, now, shared);
    const names = files.map((f) => f.file);
    const refused = files.length === 0 ? undefined : heldRefusal(files, this.#o.redact);
    if (refused !== undefined) {
      // Only this turn's changes go: an earlier card that still waits keeps its own, as the owner sees them.
      const turn = pending ? heldDiff(before, now, shared) : files;
      this.#revertHeld(
        heldDir,
        turn.map((f) => ({
          file: f.file,
          expect: f.op === "forget" ? undefined : f.text,
          to: pending ? before.get(f.file) : shared.get(f.file),
        })),
      );
      this.#o.audit?.write({
        actor: asker.sessionId,
        kind: "memory.held",
        decision: "dropped",
        reason: refused.slice(0, 200),
        refs: { scope: `repo:${repoId}`, files: turn.map((f) => f.file) },
      });
      return {
        held: turn.map((f) => f.file),
        dropped: refused,
        ...(pending ? { approvalId: pending.approvalId } : {}),
      };
    }
    const replaced = pending?.approvalId;
    // The card it replaces goes first: its outcome is no longer this session's to act on.
    if (pending) {
      this.#held.delete(asker.sessionId);
      this.#o.approvals.supersede(
        pending.approvalId,
        "replaced by a newer card of the same changes",
        "fushid",
      );
    }
    if (files.length === 0) return { held: [] };
    const action = memoryWriteAction({
      scope: `repo:${repoId}`,
      factId: (files[0] as HeldFile).file.replace(/\.md$/, ""),
      op: "update",
      text: "",
      diff: renderHeld(files),
      held: files,
    });
    const { approval, outcome } = this.#o.approvals.request({
      kind: "memory_write",
      sessionId: asker.sessionId,
      chatId: asker.chatId,
      reason: `repo memory from a coding session that read outside content (${asker.source ?? "outside content"}): later sessions of ${repoId} read it only if you approve`,
      action,
      riskReasons: [
        HELD_REASON,
        ...(replaced
          ? [`It replaces the earlier card ${replaced}: every change not yet approved is here.`]
          : []),
      ],
      outsideContent: true,
    });
    this.#held.set(asker.sessionId, { approvalId: approval.approvalId, base });
    this.#o.audit?.write({
      actor: asker.sessionId,
      kind: "memory.held",
      decision: "asked",
      refs: { scope: `repo:${repoId}`, files: names, approvalId: approval.approvalId },
    });
    void outcome.then((o) => {
      // A newer card replaced this one: that card decides.
      if (this.#held.get(asker.sessionId)?.approvalId !== approval.approvalId) return;
      this.#held.delete(asker.sessionId);
      if (o.status !== "approved") {
        const theirs = plainDir(sharedDir) ? snapshotDir(sharedDir) : new Map<string, string>();
        this.#revertHeld(
          heldDir,
          files.map((f) => ({
            file: f.file,
            expect: f.op === "forget" ? undefined : f.text,
            to: theirs.get(f.file),
          })),
        );
        this.#o.audit?.write({
          actor: asker.sessionId,
          kind: "memory.held",
          decision: "dropped",
          reason: o.status,
          refs: { scope: `repo:${repoId}`, files: names, approvalId: approval.approvalId },
        });
        this.#o.onApprovalOutcome?.(
          asker.sessionId,
          `${approval.approvalId} (your repo-memory changes: ${names.join(", ")}) was ${o.status}: they were dropped, and later sessions won't read them.`,
        );
        return;
      }
      const r = this.#applyHeld(repoId, sharedDir, files, asker.sessionId);
      this.#o.approvals.ran(
        approval.approvalId,
        asker.sessionId,
        r.ok ? "succeeded" : "failed",
        r.ok ? undefined : r.reason,
      );
      this.#o.onApprovalOutcome?.(
        asker.sessionId,
        r.ok
          ? `${approval.approvalId} was approved: your repo-memory changes (${names.join(", ")}) are in the memory later sessions read.`
          : `${approval.approvalId} was approved, but ${r.reason}. Write them again if they still matter.`,
      );
    });
    return { held: names, approvalId: approval.approvalId };
  }

  /**
   * The approved held changes, written to the shared folder: all of them, or none when one changed there since
   * the card. Each new text is first written beside its file (exclusively, a fresh name), then all are moved
   * into place, so a write that fails leaves the folder as it was.
   */
  #applyHeld(
    repoId: string,
    sharedDir: string,
    files: readonly HeldFile[],
    sessionId: string,
  ): { ok: true } | { ok: false; reason: string } {
    const scope = `repo:${repoId}` as MemoryScope;
    if (existsLink(sharedDir) && !plainDir(sharedDir))
      return { ok: false, reason: "nothing was written: FUSHI's repo memory folder isn't a plain folder" };
    const nowText = new Map<string, string | undefined>();
    for (const f of files) {
      const t = readRegular(join(sharedDir, f.file));
      if ((t === undefined ? "" : sha256(t)) !== f.base)
        return {
          ok: false,
          reason: `nothing was written: ${f.file} changed in the shared memory since the card`,
        };
      nowText.set(f.file, t);
    }
    const staged: Array<{ f: HeldFile; tmp?: string }> = [];
    try {
      mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
      for (const f of files) {
        if (f.op === "forget") {
          staged.push({ f });
          continue;
        }
        const tmp = `${join(sharedDir, f.file)}.fushi-${randomUUID()}`;
        writeFileSync(tmp, f.text, { mode: 0o600, flag: "wx" });
        staged.push({ f, tmp });
      }
    } catch (err) {
      for (const s of staged) if (s.tmp) rmSync(s.tmp, { force: true });
      return {
        ok: false,
        reason: `nothing was written: fushid couldn't write it (${(err as Error).message.slice(0, 200)})`,
      };
    }
    const done: string[] = [];
    try {
      for (const { f, tmp } of staged) {
        const target = join(sharedDir, f.file);
        if (tmp === undefined) rmSync(target, { force: true });
        else renameSync(tmp, target);
        done.push(f.file);
        // Normal memory: the owner approved its full text, so it carries no author mark, and it replaces
        // what earlier writes marked (src/core/registry/carried.ts `factMark`).
        this.#record(
          scope,
          f.file.replace(/\.md$/, ""),
          f.op,
          diff(nowText.get(f.file) ?? "", f.op === "forget" ? "" : f.text, [HELD_APPROVED_HEADER]),
          sessionId,
          true,
          sessionId,
          this.#now(),
          false,
        );
      }
    } catch (err) {
      for (const s of staged) if (s.tmp) rmSync(s.tmp, { force: true });
      return {
        ok: false,
        reason: `only ${done.length ? done.join(", ") : "none"} of them were written: ${(err as Error).message.slice(0, 200)}`,
      };
    }
    return { ok: true };
  }

  /**
   * Puts held files back (dropped changes), where the session can't reach them (`withHeld`): each file still
   * as `expect` (undefined: still absent) becomes `to` (undefined: removed). A file the session changed since
   * is its newer work, for a later card, and is left as it is.
   */
  #revertHeld(
    heldDir: string,
    items: ReadonlyArray<{ file: string; expect: string | undefined; to: string | undefined }>,
  ): void {
    if (items.length === 0) return;
    try {
      withHeld(heldDir, (dir) => {
        for (const it of items) {
          const target = join(dir, it.file);
          try {
            if (it.expect === undefined ? existsLink(target) : readRegular(target) !== it.expect) continue;
            if (it.to === undefined) rmSync(target, { force: true });
            else safeWrite(target, it.to);
          } catch {}
        }
      });
    } catch {}
  }

  /** Held changes still waiting for the owner, by session (one card each). */
  readonly #held = new Map<string, { approvalId: string; base: ReadonlyMap<string, string> }>();

  #scope(scope: string): MemoryScope {
    if (scope === "persona") return "persona";
    if (scope.startsWith("repo:") && this.#repoScopes().includes(scope as MemoryScope))
      return scope as MemoryScope;
    throw new HandlerError(error("not_found", `memory ${scope} is not registered`));
  }

  #repoScopes(): MemoryScope[] {
    return (this.#o.repos?.() ?? []).map((r) => `repo:${r.id}` as MemoryScope);
  }

  #scopeFacts(scope: MemoryScope): StoredFact[] {
    if (scope === "persona") return this.facts();
    const repo = (this.#o.repos?.() ?? []).find((r) => `repo:${r.id}` === scope);
    if (!repo) return [];
    return listMd(repo.memoryDir).map((name) => {
      const file = join(repo.memoryDir, name);
      const parsed = parseFact(readFileSync(file, "utf8"));
      return {
        factId: name.slice(0, -3),
        type: "other" as const,
        title: parsed.title,
        text: parsed.text,
        file,
      };
    });
  }

  #file(factId: string, type: MemoryType): string {
    return type === "style" ? join(this.#o.dir, "style", `${factId}.md`) : join(this.#o.dir, `${factId}.md`);
  }

  #findByTitle(title: string, type: MemoryType): StoredFact | undefined {
    return this.facts().find((f) => f.type === type && f.title.toLowerCase() === title.toLowerCase());
  }

  #newId(title: string): string {
    const base =
      title
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "fact";
    const taken = new Set(this.facts().map((f) => f.factId));
    if (!taken.has(base) && base !== "MEMORY") return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  }

  #writeIndex(): void {
    const facts = this.facts().sort(
      (a, b) => a.type.localeCompare(b.type) || a.factId.localeCompare(b.factId),
    );
    const lines = [
      "# Persona memory",
      "",
      ...facts.map(
        (f) => `- [${oneLine(f.title)}](${f.type === "style" ? "style/" : ""}${f.factId}.md) — ${f.type}`,
      ),
    ];
    atomicWrite(join(this.#o.dir, INDEX), `${lines.join("\n")}\n`);
  }

  #record(
    scope: MemoryScope,
    factId: string,
    op: "create" | "update" | "forget",
    d: string,
    sessionId: string | undefined,
    ownerConfirmed: boolean,
    actor = sessionId ?? "fushid",
    at = this.#now(),
    /** The author session's outside-content mark at the write (safeguards §3); undefined: not recorded. */
    authorOutside?: boolean,
  ): void {
    this.#o.db
      .prepare(
        `INSERT INTO memory_writes (at, scope, fact_id, op, diff, actor, session_id, owner_confirmed, author_outside)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        at.toISOString(),
        scope,
        factId,
        op,
        d,
        actor,
        sessionId ?? null,
        ownerConfirmed ? 1 : 0,
        authorOutside === undefined ? null : authorOutside ? 1 : 0,
      );
    this.#o.audit?.write({
      actor,
      kind: "memory.write",
      decision: op,
      refs: { scope, factId, ownerConfirmed },
      at,
    });
  }
}

/** Words a short description carries that say nothing about which entry it is. */
const STOPWORDS = new Set(
  "the a an about note notes entry entries fact facts memory one that this of on for to in my your re regarding which says said thing and or is it its with from".split(
    " ",
  ),
);

function ref(f: StoredFact): FactRef {
  return { factId: f.factId, type: f.type, title: f.title, text: f.text };
}

/** A fact file: front matter (`name`, `type`) and the text. */
function factContent(title: string, type: MemoryType, text: string): string {
  return `---\nname: ${oneLine(title)}\ntype: ${type}\n---\n${text}\n`;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const MENTION = /(^|\s)@[\p{L}\p{N}_]/u;
const URL_RE = /\bhttps?:\/\/|\bwww\./i;
const DIGITS = /\d{5,}/;

function internalIdPattern(adapters: readonly string[]): RegExp {
  return new RegExp(`\\b(?:${adapters.map(escapeRe).join("|")}):[A-Za-z0-9_-]{2,}`);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function listMd(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".md") && n !== INDEX && FACT_ID.test(n.slice(0, -3)))
    .filter((n) => statSync(join(dir, n)).isFile());
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function parseFact(content: string): { title: string; text: string; type: MemoryType } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (!m)
    return { title: content.split("\n")[0]?.slice(0, TITLE_MAX) ?? "", text: content.trim(), type: "other" };
  const name = /^name:\s*(.*)$/m.exec(m[1] ?? "")?.[1]?.trim() ?? "";
  const type = /^type:\s*style\s*$/m.test(m[1] ?? "") ? "style" : "other";
  return { title: name, text: (m[2] ?? "").trim(), type };
}

function atomicWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * A whole-file diff: the old lines with `-`, the new with `+`. Enough to undo a write from the registry.
 * `header` lines (`# change: c12`, `# undoes: c9`, `# tidy: t1`) come first and tie rows into one change.
 */
export function diff(before: string, after: string, header: readonly string[] = []): string {
  const minus =
    before === ""
      ? []
      : before
          .replace(/\n$/, "")
          .split("\n")
          .map((l) => `-${l}`);
  const plus =
    after === ""
      ? []
      : after
          .replace(/\n$/, "")
          .split("\n")
          .map((l) => `+${l}`);
  return [...header, "--- before", "+++ after", ...minus, ...plus].join("\n");
}

/** A recorded diff read back: its header lines and the whole file before and after (`""`: no file). */
export function parseDiff(d: string): { header: Map<string, string>; before: string; after: string } {
  const lines = d.split("\n");
  const header = new Map<string, string>();
  let i = 0;
  for (; i < lines.length && lines[i] !== "--- before"; i++) {
    const m = /^# ([a-z]+): (.+)$/.exec(lines[i] ?? "");
    if (m) header.set(m[1] as string, m[2] as string);
  }
  const body = lines.slice(i + 2);
  const before = body.filter((l) => l.startsWith("-")).map((l) => l.slice(1));
  const after = body.filter((l) => l.startsWith("+")).map((l) => l.slice(1));
  const join = (ls: string[]) => (ls.length === 0 ? "" : `${ls.join("\n")}\n`);
  return { header, before: join(before), after: join(after) };
}

/**
 * A repo-memory folder's Markdown files and their text (T12 G6): at most 200 files of 256 KiB each. Only
 * regular files, read without following a link (a session writes the folder: a link it planted is skipped,
 * so fushid never reads another file through it).
 */
export function snapshotDir(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".md"))
      .sort()
      .slice(0, 200);
  } catch {
    return out;
  }
  for (const n of names) {
    const t = readRegular(join(dir, n));
    if (t !== undefined) out.set(n, t);
  }
  return out;
}

/**
 * A regular file's text, at most 256 KiB, opened without following a link or waiting on a pipe; undefined for
 * anything else (missing, a link, a folder, a pipe, too big, unreadable).
 */
export function readRegular(file: string, max = 262_144): string | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(file).isFile()) return undefined;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    let at = 0;
    while (at < st.size) {
      const n = readSync(fd, buf, at, st.size - at, at);
      if (n === 0) break;
      at += n;
    }
    return buf.subarray(0, at).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether anything is at `file` (a link too), without following it. */
function existsLink(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes `text` to `file` through a fresh temp file of a random name, created exclusively (a link planted at
 * the name fails it), then renamed over `file` (which replaces a link there, never following it).
 */
function safeWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.fushi-${randomUUID()}`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Whether `dir` is a plain folder: there, and no link. */
export function plainDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Runs `fn` on a coding session's held memory folder where the session can't reach it (clean writers step 4).
 * The session writes that folder's own path, so it could put a link there to anywhere fushid reads or
 * writes. The folder is first renamed to a fresh name beside it, in the session's own folder, which no
 * session writes (a rename moves a link itself, never what it points at), checked to be a plain folder,
 * used, and put back (over whatever the session put at the path meanwhile). `missing`: nothing was there;
 * `tampered`: what was there was no plain folder (a link, a file), and it is removed, nothing in it read.
 */
export function withHeld<T>(
  heldDir: string,
  fn: (dir: string) => T,
): { ok: true; value: T } | { ok: false; missing: true } | { ok: false; tampered: string } {
  const away = join(dirname(heldDir), `.fushi-held-${randomUUID()}`);
  try {
    renameSync(heldDir, away);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true };
    throw err;
  }
  try {
    const st = lstatSync(away);
    if (!st.isDirectory()) {
      rmSync(away, { force: true });
      return { ok: false, tampered: st.isSymbolicLink() ? "a link" : "something other than a folder" };
    }
    return { ok: true, value: fn(away) };
  } finally {
    if (existsLink(away)) putBack(away, heldDir);
  }
}

/** The held folder back at its path; what the session put there meanwhile goes (a link unlinked, never followed). */
function putBack(away: string, heldDir: string): void {
  try {
    renameSync(away, heldDir);
    return;
  } catch {}
  try {
    rmSync(heldDir, { recursive: true, force: true });
    renameSync(away, heldDir);
  } catch {
    rmSync(away, { recursive: true, force: true });
  }
}

/**
 * Seeds a coding session's held memory copy from FUSHI's repo memory folder (clean writers step 4), once: a
 * held copy that is there already, a plain folder, is the session's own, kept across its processes. A fresh
 * copy is made beside it and moved in whole; anything else at its path (a link, a file) is removed first.
 * Only Markdown files, regular ones, from a shared folder that is a plain folder.
 */
export function seedHeld(heldDir: string, sharedDir: string): "kept" | "seeded" | "replaced" {
  const was = withHeld(heldDir, () => true);
  if (was.ok) return "kept";
  const fresh = join(dirname(heldDir), `.fushi-held-${randomUUID()}`);
  mkdirSync(fresh, { recursive: true, mode: 0o700 });
  if (plainDir(sharedDir))
    for (const [name, text] of snapshotDir(sharedDir)) safeWrite(join(fresh, name), text);
  putBack(fresh, heldDir);
  return "missing" in was ? "seeded" : "replaced";
}

/** A held copy's Markdown files and their text, read where the session can't reach them; none when it has none. */
export function heldSnapshot(heldDir: string): Map<string, string> {
  const r = withHeld(heldDir, snapshotDir);
  return r.ok ? r.value : new Map();
}

/** The first line of the diff fushid records for an approved held change (`factMark` reads it). */
export const HELD_APPROVED_HEADER = "# held: approved";

/** What changed between a held copy's `base` and `now`, against the shared folder as it is (`shared`). */
function heldDiff(
  base: ReadonlyMap<string, string>,
  now: ReadonlyMap<string, string>,
  shared: ReadonlyMap<string, string>,
): HeldFile[] {
  const files: HeldFile[] = [];
  for (const file of [...new Set([...base.keys(), ...now.keys()])].sort()) {
    const was = base.get(file);
    const is = now.get(file);
    if (was === is) continue;
    const theirs = shared.get(file);
    files.push({
      file,
      op: is === undefined ? "forget" : theirs === undefined ? "create" : "update",
      text: is ?? "",
      base: theirs === undefined ? "" : sha256(theirs),
      // Later sessions' version isn't the one this session's copy started from: approving replaces it.
      ...(theirs !== was ? { stale: true } : {}),
    });
  }
  return files;
}

/** One file of a marked coding session's held repo-memory changes (clean writers step 4). */
export interface HeldFile {
  /** Its name in the folder (`notes.md`). */
  file: string;
  op: "create" | "update" | "forget";
  /** Its full new text (`""` for a removal). */
  text: string;
  /** sha256 of the shared folder's version the card was made against; `""`: it had none. */
  base: string;
  /** That version isn't the one the session's copy started from (another session changed it meanwhile). */
  stale?: boolean;
}

/** A held change card's text, at most: the whole of it, never cut (the approval's detail is larger). */
export const HELD_CARD_MAX = 6_000;
/** The files one held card shows, at most. */
export const HELD_FILES_MAX = 10;

/** Every held repo-memory card's first reason. */
export const HELD_REASON =
  "A coding session that read outside content wrote this. Later coding sessions of the repo load their memory without asking, so it reaches them only on your tap: read every line. No drops it.";

/** Why held changes can't go on a card whole (too many, too long, a name memory can't hold, masked), or undefined. */
function heldRefusal(files: readonly HeldFile[], redact?: (t: string) => string): string | undefined {
  if (files.length > HELD_FILES_MAX)
    return `${files.length} files changed, more than one card shows (${HELD_FILES_MAX})`;
  const bad = files.find((f) => !FACT_ID.test(f.file.replace(/\.md$/, "")) || f.file === ".md");
  if (bad) return `${JSON.stringify(bad.file.slice(0, 60))} isn't a name repo memory keeps`;
  const text = renderHeld(files);
  if (text.length > HELD_CARD_MAX)
    return `they come to ${text.length} characters, more than the owner's card shows whole (${HELD_CARD_MAX}): keep repo-memory notes short`;
  if (redact && redact(text) !== text)
    return "they hold what looks like a secret, which the owner's card would mask, so they can't be shown whole";
  return undefined;
}

/** A held file's warning when later sessions' version changed after this session's copy was made. */
const STALE_LINE =
  "\n⚠ Another session changed later sessions' version after this session's copy was made: approving replaces that version with this text.";

/** A held change card's text: each file, whole, as the owner reads it. */
export function renderHeld(files: readonly HeldFile[]): string {
  return files
    .map((f) =>
      f.op === "forget"
        ? `**\`${f.file}\`**: removed${f.stale ? STALE_LINE : ""}`
        : [
            `**\`${f.file}\`** (${f.op === "create" ? "new" : "replaces the version later sessions read now"}), its full text:${f.stale ? STALE_LINE : ""}`,
            "```",
            ...f.text
              .replace(/\n$/, "")
              .split("\n")
              .map((l) => visible(l).replace(/\r/g, "\\u{D}").replace(/```/g, "'''")),
            "```",
          ].join("\n"),
    )
    .join("\n\n");
}

function sha256(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}
