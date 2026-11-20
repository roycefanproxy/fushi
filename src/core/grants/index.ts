// Write grants (owner decision 2026-11-18, walkthrough write-scope.md): an owner DM session writes only
// its own places (src/core/sessions/profiles.ts); a write elsewhere, through Write or Edit or a Bash command
// the risk check sees writing a path, holds the call and asks the owner on a card in the owner's DM:
//
//   Let this session write in `~/notes`? · [This folder, this session] [Always for this folder] [No]
//
// The buttons carry a `grant` card token (owner-only click, single use, checked against the registry by the
// intake). Their effects:
//   session  the folder joins this session's write scope (its sandbox's `allowWrite`, the guard's file
//            scope and the risk check's workspace) until the session ends;
//   always   the same for every owner session, persisted in `write_grants` until the owner revokes it with
//            `/fushi grants revoke <n>`;
//   deny     the held call is refused; the same session isn't asked about the same folder again.
// A grant covers the folder and everything under it, except the `.git` folders in it and the never-writable
// places (src/core/sessions/writescope.ts), which the sandbox still denies; a grant covering one of those
// is never offered. Grants are made only here, from a tap: no session tool makes one, and the registry is on
// every session's floor. The held call goes on once the session's sandbox has the folder (the runtime widens
// a running process; where it can't, the process restarts with the new list after the turn).
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { ApprovalOutcome, CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import {
  type Db,
  decideGrantRequest,
  type GrantRequest,
  getGrantRequest,
  getSession,
  grantDenied,
  grantsFor,
  insertGrantRequest,
  insertWriteGrant,
  liveGrants,
  pendingGrantRequests,
  revokeWriteGrant,
  setGrantRequestCard,
  type WriteGrant,
} from "../registry/index.ts";
import { realPathOf } from "../sessions/fspaths.ts";
import { grantRefusal } from "../sessions/writescope.ts";

export const GRANT_CHOICES = ["session", "always", "trusted", "deny"] as const;
export type GrantChoice = (typeof GRANT_CHOICES)[number];

/** What a held call learns: granted (for the session, or always), or why not. */
export type GrantDecision =
  | { granted: "session" | "always" }
  /** `again`: tapped after the session's mark went up; the held call is decided again (a new card). */
  | { granted: false; reason: string; again?: boolean };

const BUTTONS: CardButton[] = [
  { label: "This folder, this session", choice: "session", style: "primary" },
  { label: "Always for this folder", choice: "always" },
  { label: "Always, and its files are mine", choice: "trusted" },
  { label: "No", choice: "deny", style: "danger" },
];

export interface GrantAsk {
  sessionId: string;
  /** The folder the card offers. */
  folder: string;
  /** The path the call writes. */
  target: string;
  /** The sanitised tool, e.g. `Write` or `Bash: tee`; never an argument beyond what the label shows. */
  source: string;
  /** The session had read outside content. */
  outside: boolean;
}

export interface WriteGrantsOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  owner: Pick<OwnerDm, "sendCard">;
  /** Edits the card once decided (shown resolved, no buttons). */
  out?: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /** The owner's home folder, and FUSHI's runtime home: a grant stays inside the one and outside the other. */
  home: string;
  fushiHome: string;
  /** The write scope changed for one session, or (undefined) for every owner session. */
  scopeChanged: (sessionId: string | undefined) => void;
  /**
   * A session's outside-content mark now (safeguards §3): a grant tapped after the mark went up is
   * decided again. Without it, the mark the card was made with stands.
   */
  outside?: (sessionId: string) => boolean;
  /**
   * The owner's trusted folders, expanded (safeguards §4): no grant is offered in one, since what a session
   * wrote there would read as the owner's own.
   */
  trusted?: () => readonly string[];
  now?: () => Date;
  newId?: (kind: "request" | "grant") => string;
  log?: (message: string) => void;
}

/** A grant as `/fushi grants` lists it. */
export interface ListedGrant {
  n: number;
  grant: WriteGrant;
}

export class WriteGrants {
  readonly #o: WriteGrantsOptions;
  readonly #now: () => Date;
  /** The held calls' waits, by request ID. */
  readonly #waiting = new Map<
    string,
    { outcome: Promise<GrantDecision>; resolve: (d: GrantDecision) => void }
  >();
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WriteGrantsOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    // A request from before this fushid run: its call is gone (the process was restarted).
    for (const r of pendingGrantRequests(options.db)) {
      decideGrantRequest(options.db, r.requestId, "cancelled", "fushid", this.#now(), "restart");
      void this.#resolveCard(r, "Not decided: FUSHI restarted", "cancelled");
    }
  }

  /**
   * The folders a session may write beyond its own places: the always grants and its own session grants,
   * less any FUSHI would no longer offer (a folder that has since become, or now leads to, a refused place).
   */
  folders(sessionId: string): string[] {
    const out: string[] = [];
    for (const g of grantsFor(this.#o.db, sessionId)) {
      if (this.#refusal(g.folder) !== undefined) continue;
      if (!out.includes(g.folder)) out.push(g.folder);
    }
    return out;
  }

  /**
   * The granted folders the owner also trusts (safeguards §4), in force and still offered: a session's reads
   * of them keep it clean, as `sessions.trustedFolders` do.
   */
  trustedFolders(): string[] {
    const out: string[] = [];
    for (const g of liveGrants(this.#o.db)) {
      if (!g.trusted || this.#refusal(g.folder) !== undefined) continue;
      if (!out.includes(g.folder)) out.push(g.folder);
    }
    return out;
  }

  /** Why FUSHI won't offer a grant on `folder` (as given, or by its real path), or undefined. */
  #refusal(folder: string): string | undefined {
    const { home, fushiHome } = this.#o;
    const inside = (p: string, d: string) => p === d || p.startsWith(d.endsWith("/") ? d : `${d}/`);
    const f = resolve(folder);
    const real = realPathOf(folder);
    for (const t of this.#o.trusted?.() ?? []) {
      const rt = realPathOf(t);
      if (inside(f, resolve(t)) || inside(real, rt))
        return "it is one of your trusted folders (sessions.trustedFolders), which no session writes";
    }
    return (
      grantRefusal(folder, home, fushiHome) ??
      grantRefusal(realPathOf(folder), realPathOf(home), realPathOf(fushiHome))
    );
  }

  /**
   * Asks the owner to grant `a.folder` to the session: the card goes to the owner's DM and the outcome
   * resolves on the tap. Refused at once (no card) when FUSHI won't offer that folder, when the owner said
   * No to it in this session already, or while another of this session's cards waits.
   */
  ask(a: GrantAsk): { requestId: string; outcome: Promise<GrantDecision> } | { refused: string } {
    const refusal = this.#refusal(a.folder);
    if (refusal !== undefined)
      return { refused: `FUSHI doesn't offer a write grant on ${a.folder}: ${refusal}` };
    if (grantDenied(this.#o.db, a.sessionId, a.folder))
      return {
        refused: `The owner said No to writing in ${a.folder} in this session. Don't ask again: say what you couldn't write.`,
      };
    const waiting = pendingGrantRequests(this.#o.db, a.sessionId);
    const same = waiting.find((r) => r.folder === a.folder);
    const held = same ? this.#waiting.get(same.requestId) : undefined;
    if (same && held) return { requestId: same.requestId, outcome: held.outcome };
    if (waiting.length > 0)
      return { refused: "A write grant card is already waiting for the owner: wait for that answer first." };
    const requestId = this.#o.newId?.("request") ?? `grq_${randomBytes(8).toString("hex")}`;
    const at = this.#now();
    insertGrantRequest(this.#o.db, {
      requestId,
      sessionId: a.sessionId,
      folder: a.folder,
      target: a.target,
      source: a.source,
      outsideContent: a.outside,
      createdAt: at.toISOString(),
    });
    let resolve: (d: GrantDecision) => void = () => {};
    const outcome = new Promise<GrantDecision>((r) => {
      resolve = r;
    });
    this.#waiting.set(requestId, { outcome, resolve });
    this.#audit("grant.requested", "card", {
      requestId,
      sessionId: a.sessionId,
      folder: a.folder,
      target: a.target,
      source: a.source,
    });
    this.#enqueue(() => this.#send(requestId));
    return { requestId, outcome };
  }

  async #send(requestId: string): Promise<void> {
    const req = getGrantRequest(this.#o.db, requestId);
    if (req?.status !== "pending") return;
    const last: { token?: CardToken } = {};
    let r: Awaited<ReturnType<OwnerDm["sendCard"]>>;
    try {
      r = await this.#o.owner.sendCard((chatId) => {
        last.token = issueCardToken(this.#o.db, {
          purpose: "grant",
          refId: requestId,
          chatId,
          choices: GRANT_CHOICES,
          now: this.#now(),
        });
        return card(req, this.#o.home, last.token);
      });
    } catch (err) {
      r = { ok: false, reason: (err as Error).message };
    }
    if (!r.ok || !last.token) {
      const why = r.ok ? "no token" : r.reason;
      this.#audit("grant.card", "failed", { requestId }, why);
      this.#finish(
        requestId,
        "cancelled",
        "fushid",
        { granted: false, reason: `The owner's card couldn't be sent (${why}).` },
        "card not sent",
      );
      return;
    }
    bindCardToken(this.#o.db, last.token, r.sent.messageId);
    setGrantRequestCard(this.#o.db, requestId, r.sent.chatId, r.sent.messageId);
    this.#audit("grant.card", "sent", { requestId, messageId: r.sent.messageId });
  }

  /** The owner's tap on a grant card; the intake already checked the owner and the token. */
  async decide(i: { requestId: string; choice: string; by: string }): Promise<void> {
    const req = getGrantRequest(this.#o.db, i.requestId);
    const refs = { requestId: i.requestId, choice: i.choice };
    if (!req) return this.#audit("grant.decision", "ignored", refs, "unknown request", i.by);
    if (req.status !== "pending")
      return this.#audit("grant.decision", "ignored", refs, "decided already", i.by);
    if (!(GRANT_CHOICES as readonly string[]).includes(i.choice))
      return this.#audit("grant.decision", "ignored", refs, "unknown choice", i.by);
    const choice = i.choice as GrantChoice;
    // "Always, and its files are mine": an always grant the owner also trusts (safeguards §4).
    const scope: "session" | "always" = choice === "session" ? "session" : "always";
    const r = { ...refs, sessionId: req.sessionId, folder: req.folder };
    if (choice === "deny") {
      this.#finish(i.requestId, "denied", i.by, { granted: false, reason: "The owner said No." });
      this.#audit("grant.decision", "denied", r, undefined, i.by);
      await this.#resolveCard(
        req,
        `No: the session may not write in ${tilde(req.folder, this.#o.home)}`,
        "denied",
      );
      return;
    }
    // Decided again with the session's state now (safeguards §3): its card said it hadn't read outside
    // content, and now it has. Nothing is granted; the held call asks again, on a card that says so.
    if (!req.outsideContent && this.#o.outside?.(req.sessionId) === true) {
      const why = "the session read outside content after this card was sent";
      this.#finish(
        i.requestId,
        "cancelled",
        i.by,
        { granted: false, reason: `Not granted: ${why}.`, again: true },
        "marked since the card",
      );
      this.#audit("grant.decision", "decide_again", r, why, i.by);
      await this.#resolveCard(req, `Not granted: ${why}; it asks again`, "cancelled");
      return;
    }
    // Checked again at the tap: the folder may have become a link to a refused place since the card.
    const refusal = this.#refusal(req.folder);
    if (refusal !== undefined) {
      this.#finish(
        i.requestId,
        "cancelled",
        i.by,
        { granted: false, reason: `Not granted: ${refusal}.` },
        refusal,
      );
      this.#audit("grant.decision", "refused", r, refusal, i.by);
      await this.#resolveCard(req, `Not granted: ${refusal}`, "cancelled");
      return;
    }
    const grantId = this.#o.newId?.("grant") ?? `g_${randomBytes(6).toString("hex")}`;
    const at = this.#now();
    const db = this.#o.db;
    const own = !db.isTransaction;
    if (own) db.exec("BEGIN IMMEDIATE");
    try {
      if (!decideGrantRequest(db, i.requestId, scope, i.by, at)) {
        if (own) db.exec("ROLLBACK");
        return this.#audit("grant.decision", "ignored", refs, "decided already", i.by);
      }
      insertWriteGrant(db, {
        grantId,
        folder: req.folder,
        scope,
        sessionId: req.sessionId,
        requestId: i.requestId,
        grantedAt: at.toISOString(),
        grantedBy: i.by,
        ...(choice === "trusted" ? { trusted: true as const } : {}),
      });
      if (own) db.exec("COMMIT");
    } catch (err) {
      if (own) db.exec("ROLLBACK");
      throw err;
    }
    this.#audit("grant.granted", choice, { ...r, grantId }, undefined, i.by);
    this.#o.scopeChanged(scope === "always" ? undefined : req.sessionId);
    this.#settle(i.requestId, { granted: scope });
    const where = tilde(req.folder, this.#o.home);
    await this.#resolveCard(
      req,
      choice === "trusted"
        ? `Always, and trusted: owner sessions may write in ${where}, and reading it keeps a conversation clean (\`/fushi grants\` to revoke)`
        : scope === "always"
          ? `Always: owner sessions may write in ${where} (\`/fushi grants\` to revoke)`
          : `This session may write in ${where} until it ends`,
      "approved",
    );
  }

  /** The held call went away (a stop, the owner's new message): its card is resolved, nothing granted. */
  supersede(requestId: string, reason: string, by = "fushid"): boolean {
    const req = getGrantRequest(this.#o.db, requestId);
    if (req?.status !== "pending") return false;
    const why =
      reason === "owner_message"
        ? "The owner sent a new message instead of tapping: read it before trying again."
        : reason === "stopped"
          ? "Stopped."
          : `Not decided (${reason}).`;
    this.#finish(requestId, "cancelled", by, { granted: false, reason: why }, reason);
    this.#audit("grant.decision", "cancelled", { requestId, sessionId: req.sessionId }, reason, by);
    void this.#resolveCard(
      req,
      reason === "owner_message" ? "Not decided: you sent a new message" : `Not decided: ${reason}`,
      "cancelled",
    );
    return true;
  }

  /** Every grant in force: always grants, and session grants of sessions still open, oldest first. */
  list(): ListedGrant[] {
    const live = liveGrants(this.#o.db).filter(
      (g) => g.scope === "always" || getSession(this.#o.db, g.sessionId)?.status !== "closed",
    );
    return live.map((grant, k) => ({ n: k + 1, grant }));
  }

  /** Takes a grant back (by its number in `list()` or its ID); the line for the owner. */
  revoke(which: string, by: string): string {
    const listed = this.list();
    const hit = /^\d+$/.test(which)
      ? listed.find((l) => l.n === Number(which))
      : listed.find((l) => l.grant.grantId === which);
    if (!hit) return `No grant ${which.slice(0, 40)}: \`/fushi grants\` lists them.`;
    const g = hit.grant;
    if (!revokeWriteGrant(this.#o.db, g.grantId, by, this.#now()))
      return `Grant ${g.grantId} was revoked already.`;
    this.#audit(
      "grant.revoked",
      g.scope,
      { grantId: g.grantId, folder: g.folder, sessionId: g.sessionId },
      undefined,
      by,
    );
    this.#o.scopeChanged(g.scope === "always" ? undefined : g.sessionId);
    return `Revoked: ${tilde(g.folder, this.#o.home)} (${g.scope === "always" ? "every owner session" : `session ${g.sessionId}`}). Running sessions lose it now.`;
  }

  /** `/fushi grants` and `/fushi grants revoke <n>`, parsed by the commands (never a model). */
  command(args: readonly string[], by: string): string {
    const [sub, which, ...extra] = args;
    if (sub === undefined) return this.#listText();
    if (sub.toLowerCase() === "revoke" && which !== undefined && extra.length === 0)
      return this.revoke(which, by);
    return "Usage: `/fushi grants` · `/fushi grants revoke <n>`";
  }

  #listText(): string {
    const listed = this.list();
    if (listed.length === 0)
      return "No write grants: owner sessions write only their own places. A write elsewhere asks you on a card.";
    const lines = listed.map(({ n, grant: g }) => {
      const scope =
        g.scope === "always"
          ? `always, every owner session${g.trusted ? ", trusted (reading it keeps a conversation clean)" : ""}`
          : `this session only (${g.sessionId})`;
      return `${n}. ${tilde(g.folder, this.#o.home)} · ${scope} · since ${g.grantedAt.slice(0, 16).replace("T", " ")} · ${g.grantId}`;
    });
    return [
      "Write grants (folders owner sessions may write beyond their own places):",
      ...lines,
      "`/fushi grants revoke <n>` takes one back.",
    ].join("\n");
  }

  #finish(
    requestId: string,
    status: "denied" | "cancelled",
    by: string,
    d: GrantDecision,
    reason?: string,
  ): void {
    decideGrantRequest(this.#o.db, requestId, status, by, this.#now(), reason);
    this.#settle(requestId, d);
  }

  #settle(requestId: string, d: GrantDecision): void {
    const w = this.#waiting.get(requestId);
    this.#waiting.delete(requestId);
    w?.resolve(d);
  }

  /** Edits the card to its outcome, with no buttons and a token dead on issue. */
  async #resolveCard(req: GrantRequest, resolved: string, outcome: ApprovalOutcome): Promise<void> {
    const out = this.#o.out;
    const fresh = getGrantRequest(this.#o.db, req.requestId) ?? req;
    if (!out || fresh.chatId === undefined || fresh.messageId === undefined) return;
    const token = issueCardToken(this.#o.db, {
      purpose: "grant",
      refId: fresh.requestId,
      chatId: fresh.chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    try {
      const r = await out.edit(
        fresh.chatId,
        fresh.messageId,
        { ...card(fresh, this.#o.home, token), buttons: [], resolved, outcome },
        { dmWith: this.#o.ownerId() },
      );
      if (!r.ok) this.#log(`card ${fresh.messageId} not resolved: ${r.reason}`);
    } catch (err) {
      this.#log(`card ${fresh.messageId} not resolved: ${(err as Error).message}`);
    }
  }

  #enqueue(fn: () => Promise<void>): void {
    const next = this.#chain.then(fn);
    this.#chain = next.catch((err: unknown) => this.#log((err as Error).message));
  }

  #audit(
    kind: string,
    decision: string,
    refs: Record<string, unknown>,
    reason?: string,
    actor = "fushid",
  ): void {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason === undefined ? {} : { reason }) });
  }

  #log(message: string): void {
    this.#o.log?.(`write grants: ${message}`);
  }
}

/** `path` with the home folder shown as `~`. */
export function tilde(path: string, home: string): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function card(req: GrantRequest, home: string, token: CardToken): OutboundMessage & { form: "approval" } {
  const folder = tilde(req.folder, home);
  const reasons = [
    "This folder, this session: until the session ends.",
    "Always for this folder: every owner session, until you revoke it (`/fushi grants`).",
    "Always, and its files are mine: the same, and reading the folder keeps a conversation clean (only for a folder whose contents you'd vouch for: what a session copies in reads as yours too).",
    "A grant covers the folder and everything under it, except git folders and the places that run later as you (shell start-up files, LaunchAgents, SSH and git settings).",
  ];
  if (req.outsideContent)
    reasons.push("The session had read outside content (messages from others, alerts, logs or web pages).");
  return {
    form: "approval",
    title: `Let this session write in \`${folder}\`?`,
    summary: `Session ${req.sessionId} wants to write \`${tilde(req.target, home)}\` (from \`${req.source}\`). Owner sessions write only their own places unless you grant a folder.`,
    action: folder,
    reasons,
    token,
    buttons: BUTTONS,
  };
}
