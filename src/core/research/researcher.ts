// The quarantined researcher (safeguards §5, §7 step 5): fushid's side of one question. It checks the caps
// (questions per session, per day across FUSHI), runs the researcher's model once with fushid's gate on
// every call (the public-web rule, the page and search budgets), checks what comes back against what the
// researcher read (./result.ts), and writes one `session.research` audit row per question: who asked, the
// question's message IDs, its length and hash (never its text), every URL fetched, the searches' count, the
// result's size, how long it took and how it ended.
//
// The researcher runs with no `sessions` row: a throwaway run like the router's (src/core/runtime/module.ts
// `researchModel`), so no profile id, no migration and no transcript. Its caps count the audit rows (the
// registry's `audit_kind_at` index), so they hold across restarts, and the questions still running.
import { createHash } from "node:crypto";
import type { AuditLog } from "../audit/index.ts";
import type { Db } from "../registry/db.ts";
import { secretCheck } from "../replychecks/checks.ts";
import { linkKey } from "../replychecks/links.ts";
import {
  RESEARCH_LIMITS,
  RESEARCH_TOOLS,
  type ResearchGate,
  type ResearchLimits,
  type ResearchModel,
  researchPrompt,
} from "./model.ts";
import { type CheckedResult, checkResult, type ResearchReads, resultText } from "./result.ts";
import { type PublicWebRules, publicWebRefusal } from "./web.ts";

export const RESEARCH_AUDIT = "session.research";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How the question came: people's messages in the session's chat, a clean owner session's own, `/fushi
 * research`, or the owner's Run all on a tainted session's research card (./card.ts).
 */
export type ResearchVia = "messages" | "question" | "command" | "card";

export interface ResearchAsk {
  /** The session the result goes back to (its caps). */
  sessionId: string;
  chatId: string;
  question: string;
  via: ResearchVia;
  /** The messages the question was read from (none for a written question). */
  messageIds: readonly string[];
  /** Asked from the owner's DM: it may use the share of the day's questions kept for it. */
  ownerChat: boolean;
  /** The research card it ran from (`via: "card"`). */
  cardId?: string;
}

export type ResearchAnswer =
  | { ok: true; text: string; sources: string[]; summaryChars: number; copied: number }
  | { ok: false; reason: string };

export interface ResearcherOptions {
  db: Db;
  audit: AuditLog;
  model: ResearchModel;
  /** The hosts it never reaches (config, read at each question). */
  web: () => PublicWebRules;
  /** Known secret values: a question holding one is refused. */
  secrets: () => Iterable<string>;
  limits?: Partial<ResearchLimits>;
  now?: () => Date;
}

/** A question's identity in the audit: its length and a short hash, never its text. */
export const questionHash = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 16);

export class Researcher {
  readonly #o: ResearcherOptions;
  readonly limits: ResearchLimits;
  /** Questions running now, by session, with their chat and whether it is the owner's. */
  readonly #running = new Map<string, { chatId: string; ownerChat: boolean }>();

  constructor(o: ResearcherOptions) {
    this.#o = o;
    this.limits = { ...RESEARCH_LIMITS, ...o.limits };
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }

  /**
   * Questions that ran (any outcome but a refusal), with those running now: this session's over its life;
   * in the last 24 hours, FUSHI-wide, this chat's, and the owner's DM's (its kept share).
   */
  usage(sessionId: string, chatId?: string): { session: number; day: number; chat: number; owner: number } {
    const db = this.#o.db;
    const ran = "kind = ? AND decision <> 'refused'";
    const count = (where: string, ...args: Array<string | number>) =>
      (
        db
          .prepare(`SELECT count(*) AS n FROM audit WHERE ${ran} AND ${where}`)
          .get(RESEARCH_AUDIT, ...args) as {
          n: number;
        }
      ).n;
    const since = new Date(this.#now().getTime() - DAY_MS).toISOString();
    const running = [...this.#running.entries()];
    return {
      session: count("actor = ?", sessionId) + (this.#running.has(sessionId) ? 1 : 0),
      day: count("at >= ?", since) + running.length,
      chat:
        chatId === undefined
          ? 0
          : count("at >= ? AND json_extract(refs, '$.chatId') = ?", since, chatId) +
            running.filter(([, r]) => r.chatId === chatId).length,
      owner:
        count("at >= ? AND json_extract(refs, '$.ownerChat') = 1", since) +
        running.filter(([, r]) => r.ownerChat).length,
    };
  }

  /**
   * Why `n` more questions from the owner's DM can't all run now (the session's, the chat's and FUSHI's day
   * caps), or undefined. A research card checks it before it is sent; the questions count only when they run.
   */
  room(sessionId: string, chatId: string, n: number): string | undefined {
    const L = this.limits;
    const u = this.usage(sessionId, chatId);
    const left = (cap: number, used: number) => Math.max(0, cap - used);
    if (u.session + n > L.perSession)
      return `this session has ${left(L.perSession, u.session)} of its ${L.perSession} research questions left`;
    if (u.chat + n > L.perChat)
      return `this chat has ${left(L.perChat, u.chat)} of its ${L.perChat} research questions left in the last 24 hours`;
    if (u.day + n > L.perDay)
      return `FUSHI has ${left(L.perDay, u.day)} of its ${L.perDay} research questions left in the last 24 hours`;
    return undefined;
  }

  /** The session card's line once the session asked (undefined before). */
  cardLine(sessionId: string): string | undefined {
    const u = this.usage(sessionId);
    if (u.session === 0) return undefined;
    return `Research: ${u.session} of ${this.limits.perSession} questions used in this session (FUSHI-wide ${u.day} of ${this.limits.perDay} in 24 hours)`;
  }

  #refuse(a: ResearchAsk, reason: string, why: string): ResearchAnswer {
    this.#o.audit.write({
      actor: a.sessionId,
      kind: RESEARCH_AUDIT,
      decision: "refused",
      reason: why,
      refs: this.#askRefs(a),
    });
    return { ok: false, reason };
  }

  #askRefs(a: ResearchAsk): Record<string, unknown> {
    return {
      chatId: a.chatId,
      via: a.via,
      messageIds: [...a.messageIds],
      questionChars: a.question.length,
      questionHash: questionHash(a.question),
      ownerChat: a.ownerChat,
      ...(a.cardId !== undefined ? { cardId: a.cardId } : {}),
    };
  }

  /** One question, start to end. Never throws: a failure is the answer's reason, and audited. */
  async ask(a: ResearchAsk): Promise<ResearchAnswer> {
    const L = this.limits;
    const q = a.question.trim();
    if (q === "") return this.#refuse(a, "the question is empty", "empty");
    if (q.length > L.questionChars)
      return this.#refuse(a, `the question is over ${L.questionChars} characters`, "too-long");
    const secret = secretCheck(q, this.#o.secrets());
    if (!secret.ok)
      return this.#refuse(a, `the question ${secret.reason.replace(/^line \d+ /, "")}`, "secret");
    const u = this.usage(a.sessionId, a.chatId);
    if (u.session >= L.perSession)
      return this.#refuse(
        a,
        `this session already asked ${L.perSession} questions, the most one may`,
        "session-cap",
      );
    if (u.day >= L.perDay)
      return this.#refuse(
        a,
        `FUSHI already asked ${L.perDay} research questions in the last 24 hours, the most it may: try later`,
        "day-cap",
      );
    if (u.chat >= L.perChat)
      return this.#refuse(
        a,
        `this chat already asked ${L.perChat} research questions in the last 24 hours, the most one may: try later`,
        "chat-cap",
      );
    // The owner's DM keeps its share of the day: other chats together use the rest.
    if (!a.ownerChat && u.day - u.owner >= L.perDay - L.ownerReserve)
      return this.#refuse(
        a,
        `chats other than the owner's already asked ${L.perDay - L.ownerReserve} research questions in the last 24 hours, their share: try later`,
        "shared-cap",
      );
    if (this.#running.has(a.sessionId))
      return this.#refuse(a, "this session's last question is still being researched", "busy");

    const reads: { pages: Array<{ url: string; text: string }>; searches: string[] } = {
      pages: [],
      searches: [],
    };
    const fetched: string[] = [];
    const refused: string[] = [];
    let pages = 0;
    let searches = 0;
    // The results the runtime reported, per tool: every allowed call must have one.
    const results = { WebFetch: 0, WebSearch: 0 };
    // Once the run has an answer (or ran out of time), nothing more goes out, whatever a late call asks.
    let over = false;
    const web = this.#o.web();
    const gate: ResearchGate = {
      before: (tool, input) => {
        const why = ((): string | undefined => {
          if (over) return "the research is over";
          if (!(RESEARCH_TOOLS as readonly string[]).includes(tool)) return `${tool} isn't one of your tools`;
          if (tool === "WebSearch") {
            if (searches >= L.searches)
              return `the search budget (${L.searches}) is spent: answer from what you have`;
            searches++;
            return undefined;
          }
          const no = publicWebRefusal(input.url, web);
          if (no !== undefined) return `not fetched: ${no}. Only public web pages.`;
          if (pages >= L.pages) return `the page budget (${L.pages}) is spent: answer from what you have`;
          pages++;
          fetched.push(String(input.url).slice(0, 500));
          return undefined;
        })();
        if (why !== undefined) refused.push(tool);
        return why;
      },
      after: (tool, input, response, failed) => {
        if (over) return;
        if (tool === "WebFetch" || tool === "WebSearch") results[tool]++;
        if (failed) return;
        if (tool === "WebFetch") {
          const r = response as { code?: unknown; result?: unknown } | undefined;
          const text = typeof r?.result === "string" ? r.result : strings(response).join("\n");
          // Only a page that came back with a 2xx code it states: a redirect's note, an error page or an
          // answer of another shape isn't a source (what it says still counts for the copy check).
          const code = r?.code;
          if (typeof code === "number" && code >= 200 && code < 300 && typeof input.url === "string")
            reads.pages.push({ url: input.url, text });
          else reads.searches.push(text);
        } else if (tool === "WebSearch") reads.searches.push(strings(response).join("\n"));
      },
    };
    this.#running.set(a.sessionId, { chatId: a.chatId, ownerChat: a.ownerChat });
    const started = this.#now().getTime();
    let reply: Awaited<ReturnType<ResearchModel["research"]>>;
    try {
      reply = await this.#o.model.research({ prompt: researchPrompt(q), timeoutMs: L.timeoutMs, gate });
    } catch (err) {
      reply = {
        ok: false,
        reason: "error",
        detail: (err as Error).message,
        ms: this.#now().getTime() - started,
      };
    } finally {
      over = true;
      this.#running.delete(a.sessionId);
    }
    // Every call the gate let run must have reported its result, or fushid can't check what it read.
    const unreported = pages > results.WebFetch || searches > results.WebSearch;
    if (reply.ok && unreported)
      reply = { ok: false, reason: "error", detail: "a call's result wasn't reported", ms: reply.ms };
    let checked: CheckedResult | undefined;
    if (reply.ok) checked = checkResult(reply.text, reads as ResearchReads, L, q);
    const refs = {
      ...this.#askRefs(a),
      model: this.#o.model.model,
      urls: fetched,
      pages: reads.pages.length,
      searches,
      refusedCalls: refused.length,
      ms: reply.ms,
      ...(reply.costUsd !== undefined ? { costUsd: Math.round(reply.costUsd * 1e6) / 1e6 } : {}),
      ...(checked
        ? {
            resultChars: checked.summary.length,
            sources: checked.sources.length,
            copiedCut: checked.copied,
            unfetchedDropped: checked.unfetched,
          }
        : {}),
    };
    if (!reply.ok || !checked) {
      const timeout = !reply.ok && reply.reason === "timeout";
      this.#o.audit.write({
        actor: a.sessionId,
        kind: RESEARCH_AUDIT,
        decision: timeout ? "timeout" : "failed",
        ...(!reply.ok && reply.detail ? { reason: reply.detail.slice(0, 200) } : {}),
        refs,
      });
      return {
        ok: false,
        reason: timeout
          ? `the research ran out of time (${Math.round(L.timeoutMs / 1000)} s): ask a narrower question`
          : "the research failed: try again later",
      };
    }
    this.#o.audit.write({ actor: a.sessionId, kind: RESEARCH_AUDIT, decision: "done", refs });
    return {
      ok: true,
      text: resultText(checked),
      sources: checked.sources,
      summaryChars: checked.summary.length,
      copied: checked.copied,
    };
  }
}

/** Every string in a tool's answer (its text, its search hits' titles and snippets), URLs left out. */
function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (typeof v === "string") {
    if (linkKey(v) === undefined) out.push(v);
  } else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      if (k !== "url" && k !== "tool_use_id") strings(x, out, depth + 1);
  return out;
}
