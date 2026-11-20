// T17's save card (docs/m0/walkthroughs/evals.md §1b, Defaults 2): "Save as an eval case?" in the owner's
// DM, one per episode, ever. It goes once an episode with an incident-context turn (its session's dial is
// `serious`) has been quiet for the chat window, and at once when the owner rates one of FUSHI's replies 👎.
// Open 7 days, then edited to Expired. Save cuts the case into `~/.fushi/evals/cases/<id>/` (a draft) and
// moves the episode's recordings with it; the owner's quote-reply on the card sets its `truth` (the last
// wins) and makes it ready. Owner-only, single-use tokens, as every card (the intake checks both).
import { randomBytes } from "node:crypto";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import {
  type Db,
  decideEvalCard,
  dueEvalCards,
  type EvalCard,
  evalCardOfCase,
  evalCardOfEpisode,
  evalCardOnMessage,
  getEvalCard,
  getSession,
  insertEvalCard,
  markEvalCardSent,
  postponeEvalCard,
  staleEvalCards,
} from "../registry/index.ts";
import type { CaseFile } from "./case.ts";
import { askedQuestions, cutCase } from "./cut.ts";
import type { EvalStore } from "./store.ts";

const CHOICES = ["save", "not_now"] as const;
/** A card stays open this long (Defaults 2). */
export const EVAL_CARD_TTL_MS = 7 * 24 * 3600_000;
/** The one line of cause the owner gives, at most this long. */
export const CAUSE_MAX_CHARS = 2000;

export interface EvalCardsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  acl: () => Acl;
  owner: Pick<OwnerDm, "sendCard" | "chatId">;
  out?: Pick<ChatOut, "edit">;
  store: EvalStore;
  /** `evals.record` (`/fushi evals on|off`), read live: off sends no card. */
  enabled: () => boolean;
  /** The chat window: an incident episode's card waits this long after its last turn. */
  quietMs: () => number;
  /** A group's display name and member count, where known. */
  chatInfo?: (chatId: string) => { name?: string; members?: number };
  /** Display names of people in a chat (to keep them out of a case's text). */
  personNames?: (ids: readonly string[], chatId: string) => Promise<ReadonlyMap<string, string>>;
  /** Adapter prefixes of internal IDs, scrubbed from a cut case: the names in fushid's module map. */
  adapters: readonly string[];
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

export class EvalCards {
  readonly #o: EvalCardsOptions;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(o: EvalCardsOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }

  #log(m: string): void {
    this.#o.log?.(`evals: ${m}`);
  }

  #on(): boolean {
    try {
      return this.#o.enabled();
    } catch {
      return false;
    }
  }

  /** Resolves once the taps, ticks and causes queued so far are done. */
  idle(): Promise<void> {
    return this.#chain.then(
      () => undefined,
      () => undefined,
    );
  }

  // ---- Triggers ----

  /**
   * A session's turn ended: in an incident context (dial `serious`; never a job run), its episode's card
   * is due once the episode is quiet for the chat window, counted from this turn.
   */
  turnEnded(t: { sessionId: string; episodeId: string; chatId: string }): void {
    if (!this.#on()) return;
    try {
      const s = getSession(this.#o.db, t.sessionId);
      if (s?.dial !== "serious" || s.jobId !== undefined) return;
      const now = this.#now();
      const due = new Date(now.getTime() + this.#o.quietMs());
      const card = evalCardOfEpisode(this.#o.db, t.episodeId);
      if (card) postponeEvalCard(this.#o.db, card.cardId, due);
      else
        insertEvalCard(this.#o.db, {
          cardId: this.#id(),
          episodeId: t.episodeId,
          chatId: t.chatId,
          via: "incident",
          dueAt: due,
          at: now,
        });
    } catch (err) {
      this.#log(`turn not noted: ${(err as Error).message}`);
    }
  }

  /** The owner rated one of FUSHI's replies: a 👎 sends its episode's card at once (if it never had one). */
  rated(r: {
    chatId: string;
    messageId: string;
    rating: "up" | "down";
    action: string;
    byOwner: boolean;
  }): void {
    if (!this.#on() || !r.byOwner || r.rating !== "down" || r.action !== "added") return;
    try {
      const row = this.#o.db
        .prepare(
          "SELECT episode_id FROM chat_messages WHERE chat_id = ? AND message_id = ? AND from_fushi = 1",
        )
        .get(r.chatId, r.messageId) as { episode_id: string | null } | undefined;
      if (!row?.episode_id) return;
      const now = this.#now();
      const card = evalCardOfEpisode(this.#o.db, row.episode_id);
      if (card && card.status !== "waiting") return;
      if (card)
        this.#o.db
          .prepare(
            "UPDATE eval_cards SET via = 'rating', due_at = ?, rated_message_id = ?, rated_at = ? WHERE card_id = ? AND status = 'waiting'",
          )
          .run(now.toISOString(), r.messageId, now.toISOString(), card.cardId);
      else
        insertEvalCard(this.#o.db, {
          cardId: this.#id(),
          episodeId: row.episode_id,
          chatId: r.chatId,
          via: "rating",
          dueAt: now,
          rated: { messageId: r.messageId, at: now },
          at: now,
        });
      void this.tick();
    } catch (err) {
      this.#log(`rating not noted: ${(err as Error).message}`);
    }
  }

  #id(): string {
    return this.#o.newId?.() ?? `ec_${randomBytes(6).toString("hex")}`;
  }

  // ---- The minute tick ----

  /** Due cards go out; open ones past their 7 days are edited to Expired. */
  tick(): Promise<void> {
    return this.#serial(async () => {
      const now = this.#now();
      for (const card of staleEvalCards(this.#o.db, new Date(now.getTime() - EVAL_CARD_TTL_MS))) {
        if (!decideEvalCard(this.#o.db, card.cardId, { status: "expired", by: "fushid", at: now })) continue;
        this.#o.audit.write({
          actor: "fushid",
          kind: "eval.card_expired",
          decision: "expired",
          refs: { cardId: card.cardId },
        });
        await this.#resolve(card, "Expired", "expired");
      }
      if (!this.#on()) return;
      for (const card of dueEvalCards(this.#o.db, now)) {
        // One left waiting longer than a card would stay open (recording was off meanwhile) is dropped.
        if (now.getTime() - Date.parse(card.dueAt) > EVAL_CARD_TTL_MS) {
          this.#o.db
            .prepare(
              "UPDATE eval_cards SET status = 'expired', decided_at = ?, decided_by = 'fushid' WHERE card_id = ?",
            )
            .run(now.toISOString(), card.cardId);
          continue;
        }
        await this.#send(card);
      }
    });
  }

  async #send(card: EvalCard): Promise<void> {
    const box: { token?: CardToken } = {};
    const r = await this.#o.owner.sendCard((chatId) => {
      box.token = issueCardToken(this.#o.db, {
        purpose: "evals",
        refId: card.cardId,
        chatId,
        choices: CHOICES,
        ttlMs: EVAL_CARD_TTL_MS,
        now: this.#now(),
      });
      return this.#message(card, box.token);
    });
    if (!r.ok || !box.token) {
      this.#log(`card not sent: ${r.ok ? "no token" : r.reason}`);
      return;
    }
    bindCardToken(this.#o.db, box.token, r.sent.messageId);
    markEvalCardSent(this.#o.db, card.cardId, r.sent.chatId, r.sent.messageId, this.#now());
    this.#o.audit.write({
      actor: "fushid",
      kind: "eval.card_sent",
      decision: "sent",
      refs: { cardId: card.cardId, episodeId: card.episodeId, via: card.via },
    });
  }

  /** "W · 14:02–14:31 · 3 questions · 7 tool calls recorded · oncall incident". */
  #line(card: EvalCard): string {
    const db = this.#o.db;
    const rows = db
      .prepare("SELECT sender, from_fushi, sent_at FROM chat_messages WHERE episode_id = ? ORDER BY sent_at")
      .all(card.episodeId) as Array<{ sender: string; from_fushi: number; sent_at: string }>;
    const alerts = new Set(this.#o.acl().alertSources.map((a) => a.id));
    const questions = rows.filter((r) => r.from_fushi !== 1 && !alerts.has(r.sender)).length;
    const first = rows[0]?.sent_at;
    const last = rows.at(-1)?.sent_at;
    const span = first && last ? `${hhmm(first)}–${hhmm(last)}` : undefined;
    // A saved case's recordings moved with it.
    const store = this.#o.store;
    const calls =
      store.recordingsOf(card.episodeId).length +
      (card.caseId && store.hasCase(card.caseId) ? store.recordingCount(store.readCase(card.caseId)) : 0);
    const name = this.#chatName(card.chatId);
    const kind = this.#o.acl().chats.find((c) => c.id === card.chatId)?.kind;
    const why =
      card.via === "rating"
        ? `you rated 👎 a reply${card.ratedAt ? ` at ${hhmm(card.ratedAt)}` : ""} in ${name}`
        : `${kind ?? "DM"} incident`;
    return [
      name,
      ...(span ? [span] : []),
      plural(questions, "question"),
      `${plural(calls, "tool call")} recorded`,
      why,
    ].join(" · ");
  }

  #chatName(chatId: string): string {
    const c = this.#o.acl().chats.find((x) => x.id === chatId);
    if (!c) return "our DM";
    const name = this.#o.chatInfo?.(chatId)?.name;
    return name ? name.slice(0, 60) : (c.handle ?? "a group");
  }

  #message(card: EvalCard, token: CardToken, resolved?: string, outcome?: "approved" | "denied" | "expired") {
    const buttons: CardButton[] = [
      { label: "Save", choice: "save", style: "primary" },
      { label: "Not this one", choice: "not_now" },
    ];
    const message: OutboundMessage = {
      form: "approval",
      title: "Save as an eval case?",
      summary:
        "Keep this conversation as an eval case: its messages (people as roles, no names or IDs), its context and the tool calls recorded live, under ~/.fushi/evals/. Nothing is kept unless you tap Save.",
      action: this.#line(card),
      reasons: ["`fushi eval list` shows the cases; `/fushi evals off` stops recording and these cards."],
      token,
      buttons: resolved === undefined ? buttons : [],
      ...(resolved !== undefined ? { resolved, outcome: outcome ?? "approved" } : {}),
    };
    return message;
  }

  async #resolve(
    card: EvalCard,
    resolved: string,
    outcome: "approved" | "denied" | "expired",
  ): Promise<void> {
    const cur = getEvalCard(this.#o.db, card.cardId) ?? card;
    const out = this.#o.out;
    if (!out || cur.cardChatId === undefined || cur.messageId === undefined) return;
    const token = issueCardToken(this.#o.db, {
      purpose: "evals",
      refId: cur.cardId,
      chatId: cur.cardChatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    try {
      await out.edit(cur.cardChatId, cur.messageId, this.#message(cur, token, resolved, outcome), {
        dmWith: this.#o.acl().owner.id,
      });
    } catch (err) {
      this.#log(`card ${cur.messageId} not edited: ${(err as Error).message}`);
    }
  }

  // ---- The owner's tap (the intake checked the owner and the token) ----

  click(i: { cardId: string; choice: string; by: string }): Promise<void> {
    return this.#serial(async () => {
      const card = getEvalCard(this.#o.db, i.cardId);
      if (card?.status !== "offered") return;
      const at = this.#now();
      if (i.choice === "not_now") {
        if (!decideEvalCard(this.#o.db, card.cardId, { status: "declined", by: i.by, at })) return;
        this.#o.audit.write({
          actor: i.by,
          kind: "eval.card_declined",
          decision: "declined",
          refs: { cardId: card.cardId },
        });
        await this.#resolve(card, "Not saved", "denied");
        return;
      }
      if (i.choice !== "save") return;
      let saved: { caseId: string; messages: number; recordings: number };
      try {
        saved = await this.#save(card, i.by);
      } catch (err) {
        this.#log(`case not saved: ${(err as Error).message}`);
        await this.#resolve(card, `Not saved: ${(err as Error).message.slice(0, 200)}`, "denied");
        return;
      }
      this.#o.audit.write({
        actor: i.by,
        kind: "eval.case_saved",
        decision: "saved",
        refs: {
          cardId: card.cardId,
          caseId: saved.caseId,
          messages: saved.messages,
          recordings: saved.recordings,
        },
      });
      await this.#resolve(
        card,
        `✓ Saved as ${saved.caseId}. What was the real cause? Quote-reply this card with one line.`,
        "approved",
      );
    });
  }

  async #save(card: EvalCard, by: string): Promise<{ caseId: string; messages: number; recordings: number }> {
    const store = this.#o.store;
    const caseId = store.nextCaseId();
    const db = this.#o.db;
    const dial = (
      db
        .prepare(
          "SELECT dial FROM sessions WHERE episode_id = ? AND dial IS NOT NULL ORDER BY created_at LIMIT 1",
        )
        .get(card.episodeId) as { dial: "serious" | "light" | "relaxed" } | undefined
    )?.dial;
    const senders = (
      db
        .prepare("SELECT DISTINCT sender FROM chat_messages WHERE episode_id = ? AND from_fushi = 0")
        .all(card.episodeId) as Array<{ sender: string }>
    ).map((r) => r.sender);
    const acl = this.#o.acl();
    let names: ReadonlyMap<string, string> = new Map();
    try {
      names = (await this.#o.personNames?.([...senders, acl.owner.id], card.chatId)) ?? new Map();
    } catch {}
    const cut = cutCase({
      db,
      acl,
      caseId,
      episodeId: card.episodeId,
      ...(dial ? { dial } : {}),
      via: card.via,
      ...(card.ratedAt ? { rated: { at: card.ratedAt } } : {}),
      ...(this.#o.chatInfo ? { chatInfo: this.#o.chatInfo } : {}),
      names,
      adapters: this.#o.adapters,
      now: this.#now(),
    });
    store.writeCase(cut.case);
    const recordings = store.moveRecordings(card.episodeId, caseId);
    if (!decideEvalCard(db, card.cardId, { status: "saved", caseId, by, at: this.#now() }))
      throw new Error("the card was decided meanwhile");
    return { caseId, messages: cut.messages, recordings };
  }

  // ---- The cause ----

  /**
   * The owner's message in the DM quote-replying a saved case's card: its one line is the case's `truth`.
   * True when it took the message (it isn't routed then).
   */
  ownerReply(m: { chatId: string; parentId?: string; text: string; by: string }): boolean {
    if (m.parentId === undefined) return false;
    const card = evalCardOnMessage(this.#o.db, m.chatId, m.parentId);
    if (card?.status !== "saved" || !card.caseId) return false;
    const line = m.text.replace(/\s+/g, " ").trim();
    if (line === "") return true;
    const caseId = card.caseId;
    void this.setCause(caseId, line, m.by).catch((err: unknown) =>
      this.#log(`cause for ${caseId} not set: ${(err as Error).message}`),
    );
    return true;
  }

  /**
   * Sets a case's `truth` (the last one wins) and makes it ready; the askers' questions become ungraded
   * sub-questions the first time. Audited; the case's card, if it has one, shows the new line.
   */
  setCause(caseId: string, line: string, by: string): Promise<CaseFile> {
    return this.#serial(async () => {
      const text = line.replace(/\s+/g, " ").trim().slice(0, CAUSE_MAX_CHARS);
      if (text === "") throw new Error("the cause is one line of text");
      const store = this.#o.store;
      const c = store.readCase(caseId);
      const replaced = c.truth !== undefined;
      const next: CaseFile = {
        ...c,
        truth: text,
        status: "ready",
        questions: c.questions.length > 0 ? c.questions : askedQuestions(c),
      };
      store.writeCase(next);
      this.#o.audit.write({
        actor: by,
        kind: "eval.case_truth",
        decision: replaced ? "replaced" : "set",
        refs: { caseId },
      });
      const card = evalCardOfCase(this.#o.db, caseId);
      if (card) await this.#resolve(card, `✓ ${caseId} · cause: ${text.slice(0, 300)}`, "approved");
      return next;
    });
  }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Local `HH:MM` of an ISO time. */
function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
