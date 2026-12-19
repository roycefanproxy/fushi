// What a pack install refused, told to the owner by fushid itself (owner decision 2026-12-04; ./install.ts).
// A session asking to install or update a pack hears only the kind of problem and the kind of file: the
// detail quotes the source (a file's name, a key in policy.yaml, a YAML error's excerpt of a line), and a
// source's text can't keep a session clean. The owner gets the detail here, as a notice in the DM.
//
// The notice is fushid's own (`owner_notice`, no session), so a session that later reads it back
// (`chat_history`, a quote) is marked as having read outside content (src/core/registry/carried.ts
// `fushiLineMark`), and a history read at start never brings FUSHI's own messages in as messages. Its last
// line asks the owner not to paste or quote it to FUSHI: pasted, its text would count as the owner's own.
//
// A change (owner decision 2026-12-14) says "didn't change it". A change the loader refuses reaches here only
// when the source doesn't load as it is, before the change (`asIs`): the detail is then the source's own, and
// the notice says the problem is in the source's files, not in what the conversation proposed. A problem in a
// session's own draft never reaches here (./draft.ts).
//
// Bounded: the source's words are written out (invisible characters and lone CRs as `\u{…}`), fenced,
// each line wrapped and the whole cut. The same detail for the same pack is told once an
// hour (a guard deciding a call again, a retry, the tap's own check), and at most NOTICES_PER_HOUR are sent
// in all; a send that fails doesn't count, and the next refusal tries again. Every refusal goes to fushid's
// log (a repeat within the hour as a short line); one the owner isn't told is there only. `tell` answers
// whether the owner has the notice, so the session hears which.
import { createHash } from "node:crypto";
import { cutAt, visible, wrap } from "./card.ts";

/** The same detail for the same pack is told again only after this long. */
export const REPEAT_AFTER_MS = 60 * 60 * 1000;
/** At most this many notices sent an hour, whatever they say (a failed send doesn't count). */
export const NOTICES_PER_HOUR = 6;
/** The detail's lines (longer ones wrap, every character kept) and its whole, at most, as a notice shows them. */
export const NOTICE_LINE_MAX = 300;
export const NOTICE_DETAIL_MAX = 1_500;

export interface RefusalNoticesOptions {
  /** Sends one text to the owner's DM (OwnerDm's `send`): ok, or why not (the DM isn't known yet). */
  send: (text: string) => Promise<{ ok: boolean; reason?: string }>;
  log: (line: string) => void;
  now?: () => Date;
}

/**
 * One refusal's detail: the pack, the source as config.yaml registers it, and what exactly is wrong.
 * `kind` `fushi`: a failure on FUSHI's side (its packs folder, its temp folder), not the source's. `action`:
 * what the conversation asked, an install (the default) or a change. `asIs` (owner decision 2026-12-14): a
 * change refused because the source doesn't load as it is, before the change: the detail is the source's
 * own, and the notice says the conversation's draft isn't the problem.
 */
export interface RefusalDetail {
  pack: string;
  where?: string;
  detail: string;
  /**
   * `editor` (owner decision 2026-12-19, ./editor.ts): FUSHI's pack editor wrote no change; the detail is its
   * own reason, or its last check's problems.
   */
  kind?: "source" | "fushi" | "editor";
  action?: "install" | "change";
  asIs?: boolean;
  /** For `editor`: it worked from a suggestion of a session that had read outside content. */
  untrusted?: boolean;
}

interface Told {
  at: number;
  /** Whether the owner has it: settles when the send does. */
  told: Promise<boolean>;
}

export class RefusalNotices {
  readonly #o: RefusalNoticesOptions;
  readonly #now: () => Date;
  /** Each pack's detail (by its hash) told within the hour, or being told. */
  readonly #told = new Map<string, Told>();
  /** The hour's notices, sent or being sent: one slot each, given back if its send fails. */
  #sent: Array<{ at: number }> = [];

  constructor(o: RefusalNoticesOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  /**
   * Tells the owner, unless told within the hour (then as that notice went) or past the hour's cap. True
   * once the owner has the notice; false when they don't (the send failed, the cap, the DM unknown): then
   * only fushid's log has it. The log keeps every refusal either way.
   */
  tell(r: RefusalDetail): Promise<boolean> {
    const now = this.#now().getTime();
    for (const [k, t] of this.#told) if (now - t.at >= REPEAT_AFTER_MS) this.#told.delete(k);
    this.#sent = this.#sent.filter((s) => now - s.at < REPEAT_AFTER_MS);
    // The source as registered is part of it: pointed elsewhere, the same problem there is news.
    const key = `${r.pack}\0${r.where ?? ""}\0${r.kind ?? "source"}\0${createHash("sha256").update(r.detail).digest("hex")}`;
    const prior = this.#told.get(key);
    if (prior) {
      this.#o.log(
        `packs: ${r.action === "change" ? "change" : "install"} of ${r.pack} refused again, as at ${new Date(prior.at).toISOString()} (told once an hour)`,
      );
      return prior.told;
    }
    const line = `packs: ${r.action === "change" ? "change" : "install"} of ${r.pack} refused: ${cutAt(oneLine(r.detail), NOTICE_DETAIL_MAX)}`;
    if (this.#sent.length >= NOTICES_PER_HOUR) {
      this.#o.log(`${line} (not sent to the owner: ${NOTICES_PER_HOUR} notices this hour already)`);
      return Promise.resolve(false);
    }
    this.#o.log(line);
    const slot = { at: now };
    this.#sent.push(slot);
    const entry = { at: now } as Told;
    const failed = (why: string): false => {
      // Not told: the slot goes back, and the next refusal tries again (unless a newer one holds the key).
      this.#sent = this.#sent.filter((s) => s !== slot);
      if (this.#told.get(key) === entry) this.#told.delete(key);
      this.#o.log(`packs: the notice for ${r.pack} didn't reach the owner: ${why}`);
      return false;
    };
    let sending: Promise<{ ok: boolean; reason?: string }>;
    try {
      sending = this.#o.send(refusalNotice(r));
    } catch (err) {
      sending = Promise.reject(err);
    }
    entry.told = sending.then(
      (s) => (s.ok ? true : failed(s.reason ?? "not sent")),
      (err: unknown) => failed(err instanceof Error ? err.message : String(err)),
    );
    this.#told.set(key, entry);
    return entry.told;
  }
}

/** A notice's last line when it quotes a pack's text: not to bring that text to FUSHI. */
export const NOTICE_NOT_TO_FUSHI =
  "Don't paste or quote this notice to FUSHI: pasted, the pack's text in it would count as your own words; quoted, the conversation that reads it can't install packs or change config after.";

/** The owner's notice: what was refused, then the detail as the source's words, fenced and bounded. */
export function refusalNotice(r: RefusalDetail): string {
  const from = r.where ? ` from ${r.where}` : "";
  if (r.kind === "editor")
    return [
      `Pack ${r.pack}: FUSHI's pack editor didn't write the change you asked for in a conversation${r.untrusted ? ", working from FUSHI's suggestion from a session that read outside content" : ""}. The conversation was told only that; what the editor said, which can quote the pack's files:`,
      ...fenced(r.detail),
      "Answer it in the conversation in your own words, then ask again, or change the pack's source yourself. Nothing was changed or installed.",
      NOTICE_NOT_TO_FUSHI,
    ].join("\n");
  const fushi = r.kind === "fushi";
  const change = r.action === "change";
  const did = change ? `change it${r.where ? ` (its source is ${r.where})` : ""}` : `install it${from}`;
  const nothing = change ? "Nothing was changed or installed." : "Nothing was installed.";
  return [
    fushi
      ? `Pack ${r.pack}: FUSHI didn't ${did}, which a conversation asked for: something failed on FUSHI's side (its own folders), not in the source. The conversation was told only that; the error, which can name the pack's files:`
      : r.asIs
        ? `Pack ${r.pack}: FUSHI didn't ${did}, which a conversation asked for, because the source doesn't load as it is now, before that change: this is in the source's own files, not in what the conversation proposed. The conversation was told only the kind of problem; what exactly is wrong, quoting the source:`
        : `Pack ${r.pack}: FUSHI didn't ${did}, which a conversation asked for. The conversation was told only the kind of problem; what exactly is wrong, quoting the source:`,
    ...fenced(r.detail),
    fushi
      ? `Fix it at the terminal, then ask again. ${nothing}`
      : `Fix the source, then ask again. ${nothing}`,
    NOTICE_NOT_TO_FUSHI,
  ].join("\n");
}

/**
 * `text` as a code block for the owner: each line break (LF or CRLF) a line, a lone CR and invisible
 * characters written out as `\u{…}` (a CR can make a chat or a terminal show one line over another), a
 * fence of its own neutralised; a line longer than NOTICE_LINE_MAX wraps onto `↪ ` lines with every
 * character kept, and the whole is cut at NOTICE_DETAIL_MAX (never inside a surrogate pair).
 */
export function fenced(text: string): string[] {
  const out: string[] = [];
  let total = 0;
  let cut = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = visible(raw).replace(/\r/g, "\\u{D}").replace(/```/g, "'''");
    for (const piece of wrap(line, NOTICE_LINE_MAX)) {
      if (total + piece.length > NOTICE_DETAIL_MAX) {
        const room = NOTICE_DETAIL_MAX - total;
        const rest = room > 0 ? cutAt(piece, room) : "";
        if (rest !== "") out.push(rest);
        cut = true;
        break;
      }
      out.push(piece);
      total += piece.length + 1;
    }
    if (cut) break;
  }
  if (cut) out.push(`… (cut at ${NOTICE_DETAIL_MAX} characters)`);
  return ["```", ...out, "```"];
}

/** fushid's log line: one line, invisible characters written out, every line break folded. */
const oneLine = (s: string) => visible(s).replace(/\s*[\r\n]+\s*/g, " ");
