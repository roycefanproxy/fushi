// Host access (T7; owner-approved 2026-11-12): the owner's one-tap answer when a session's sandboxed command
// was refused a host outside the allowlist. The guard reads Claude Code's own signal (./violations.ts) and
// hands the hosts here; fushid (never the model) sends the owner a card in the owner's DM:
//
//   A session tried to reach `<host>` (from `Bash: curl`) · [Allow for sessions] [Allow for this session] [Deny]
//
// at most one per host per hour (HOST_CARD_INTERVAL_MS). The buttons carry a `host` card token (owner-only
// click, single use, checked against the registry by the intake). Their effects:
//   allow_all      fushid adds the host to `sessions.internalHosts` in the persona's config.yaml (to its old
//                  name, `sessions.companyHosts`, while the file has that key; never both), an atomic
//                  write that keeps the file's comments, checked against the schema first, audited; every
//                  session started after it gets the host, the requesting session from its next turn;
//   allow_session  the requesting session alone gets the host, from its next turn until it ends ("allow
//                  once" as the owner asked for it is not offered: the SDK sandbox's allowlist is fixed when
//                  the session's Claude Code process starts, so the narrowest safe grant is the session);
//   deny           audited; the session is told not to retry.
// A credentialed host (`sessions.hostKinds.credentialed`: an API that takes the owner's own login) gets a
// card with Deny only, and no tap can allow it: in an owner session's sandbox, any process could call it with
// the credentials a CLI keeps in the home. It is reached only through manifest tools (safeguards §3).
// A marked session gets a card with Deny only and loses the hosts the owner allowed it alone, but for an
// owner DM session that keeps its capabilities once marked (the owner's `sessions.ownerDm.whenMarked: keep`,
// owner decision 2026-12-13): its hosts and card are a clean session's, the card's first line saying the chat
// read outside content.
// In each case the session gets a note for its next turn; when allowed, its warm process is closed (after the
// running turn) so the next one starts with the widened allowlist. Changing the allowlist from chat is this
// card only: FUSHI never changes its own config on the model's initiative (the floor).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { ApprovalOutcome, CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { checkOwnerTap, resolveOwnerCard, sendOwnerCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import { internalHostsKey, PersonaConfig } from "../config/schema.ts";
import { addInternalHostItem, addPersonaConfigItem } from "../config/write.ts";
import {
  type Db,
  decideHostRequest,
  getHostRequest,
  type HostRequest,
  insertHostRequest,
  lastHostRequestAt,
  sessionAllowedHosts,
  setHostRequestCard,
} from "../registry/index.ts";
import { Serial } from "../util/serial.ts";
import {
  checkHostPattern,
  coveredBy,
  type HostKinds,
  hostFloor,
  isConnectableHost,
  matchesAny,
  normaliseHost,
} from "./hosts.ts";

export const HOST_CHOICES = ["allow_all", "allow_session", "deny"] as const;
export type HostChoice = (typeof HOST_CHOICES)[number];
/** One card per host per this long. */
export const HOST_CARD_INTERVAL_MS = 60 * 60 * 1000;

const BUTTONS: CardButton[] = [
  { label: "Allow for sessions", choice: "allow_all", style: "primary" },
  { label: "Allow for this session", choice: "allow_session" },
  { label: "Deny", choice: "deny", style: "danger" },
];
/**
 * A tainted session's card (safeguards §3): no lasting allow. "This call" is all a tainted session may be
 * given, and the sandbox can't be widened for one call, so only the denial is offered.
 */
const TAINTED_CHOICES = ["deny"] as const;
const TAINTED_BUTTONS: CardButton[] = [{ label: "Deny", choice: "deny", style: "danger" }];
/** Why a card offers no allow: the session read outside content, or the host takes the owner's login. */
type CardLimit = "tainted" | "credentialed" | undefined;
/**
 * A clean card's first line for a session that read outside content and keeps its network (owner decision
 * 2026-12-13). A closed template.
 */
export const HOST_FROM_OUTSIDE =
  "This chat read outside content: allow the host only if you expect this session to reach it.";

export interface HostBlocked {
  sessionId: string;
  hosts: readonly string[];
  /** The sanitised tool, e.g. `Bash: curl` or `code-search › Bash: curl`; never an argument. */
  source: string;
}

export interface HostAccessOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  /** The persona's config.yaml (`sessions.internalHosts`). */
  configFile: string;
  /** `sessions.internalHosts` as loaded at start. */
  internalHosts: readonly string[];
  /** `sessions.hostKinds` as loaded at start (the network floor, safeguards §3). */
  hostKinds?: HostKinds;
  owner: Pick<OwnerDm, "sendCard">;
  /** Edits the card once decided (shown resolved, no buttons). */
  out?: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /**
   * A session's outside-content mark now (safeguards §3): a marked session's card offers no allow, a tap
   * after the mark allows nothing, and its hosts are the internal hosts only.
   */
  outside(sessionId: string): boolean;
  /**
   * Whether a session keeps its network once marked (owner decision 2026-12-13: an owner DM session under
   * `sessions.ownerDm.whenMarked: keep`): its hosts and card stay a clean session's, the card warning first.
   * Absent: none does.
   */
  keeps?(sessionId: string): boolean;
  /** The requesting session: its next turn's note, and its process restarted with the new allowlist. */
  sessions: { addNote(sessionId: string, note: string): void; widened(sessionId: string): void };
  now?: () => Date;
  newId?: () => string;
  intervalMs?: number;
  log?: (message: string) => void;
}

export class HostAccess {
  readonly #o: HostAccessOptions;
  readonly #now: () => Date;
  #internal: string[];
  #private: string[];
  readonly #multiTenant: readonly string[];
  readonly #credentialed: readonly string[];
  readonly #serial = new Serial({ onError: (err) => this.#log(`blocked host: ${(err as Error).message}`) });

  constructor(options: HostAccessOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#internal = [...options.internalHosts];
    this.#private = [...(options.hostKinds?.private ?? [])];
    this.#multiTenant = [...(options.hostKinds?.multiTenant ?? [])];
    this.#credentialed = [...(options.hostKinds?.credentialed ?? [])];
    // Credentialed wins (safeguards §3): a host listed under both kinds is never private.
    this.#private = this.#private.filter((h) => !coveredBy(h, this.#credentialed));
  }

  /** The host kinds now (with any host the owner allowed for sessions from a card, private by that tap). */
  hostKinds(): HostKinds {
    return { private: this.#private, multiTenant: this.#multiTenant, credentialed: this.#credentialed };
  }

  /**
   * The network floor of a session's hosts (safeguards §3): what its sandbox may reach (`allowed`: private
   * hosts, and the hosts the owner allowed for it alone on a card) and what it denies (`denied`: every
   * multi-tenant host). A tainted session's own hosts were dropped from `hosts` already.
   */
  floor(sessionId: string, hosts: readonly string[]): { allowed: string[]; denied: string[] } {
    const own = this.#tainted(sessionId) ? [] : sessionAllowedHosts(this.#o.db, sessionId);
    const f = hostFloor(hosts, this.hostKinds(), own);
    return { allowed: f.allowed, denied: f.denied };
  }

  /** The internal hosts now (with any the owner added from a card). */
  internalHosts(): readonly string[] {
    return this.#internal;
  }

  /**
   * What a session's sandbox and risk checks allow: the internal hosts and its own allowed hosts. A tainted
   * session's never include its own (safeguards §3): what the owner allowed it before the mark stays off.
   */
  sessionHosts(sessionId: string): string[] {
    if (this.#tainted(sessionId)) return [...this.#internal];
    return [...new Set([...this.#internal, ...sessionAllowedHosts(this.#o.db, sessionId)])];
  }

  /**
   * The session read outside content (its outside-content mark now) and doesn't keep its network once marked
   * (`keeps`, owner decision 2026-12-13).
   */
  #tainted(sessionId: string): boolean {
    return this.#o.outside(sessionId) && this.#o.keeps?.(sessionId) !== true;
  }

  /** A clean card's warning: the session read outside content and keeps its network once marked. */
  #warned(sessionId: string): boolean {
    return this.#o.outside(sessionId) && this.#o.keeps?.(sessionId) === true;
  }

  /** A session's sandboxed command was refused these hosts: a card per host not carded within the hour. */
  blocked(b: HostBlocked): Promise<void> {
    return this.#serial.run(() => this.#blocked(b));
  }

  async #blocked(b: HostBlocked): Promise<void> {
    for (const raw of b.hosts) {
      const host = normaliseHost(raw);
      if (!isConnectableHost(host)) continue;
      const refs = { host, sessionId: b.sessionId, source: b.source };
      if (matchesAny(host, this.#multiTenant)) {
        // Multi-tenant (safeguards §3): never in a sandbox, whatever a tap says, so no card.
        this.#audit("network.host_blocked", "multi_tenant", refs);
        this.#o.sessions.addNote(
          b.sessionId,
          `${host} is multi-tenant (others can receive what it's sent): no session's sandbox reaches it. Use a pack tool for it; don't retry from the shell.`,
        );
        continue;
      }
      const credentialed = coveredBy(host, this.#credentialed);
      if (credentialed) {
        // Credentialed (safeguards §3): never in a sandbox, so the card below offers only Deny.
        this.#o.sessions.addNote(
          b.sessionId,
          `${host} takes the owner's own login: no session's sandbox reaches it, and the owner can't allow it from a card. Use a pack tool for it; don't retry from the shell.`,
        );
      } else if (matchesAny(host, this.sessionHosts(b.sessionId))) {
        // An internal host the floor keeps out of the sandbox (safeguards §3): multi-tenant, or not classified.
        if (!matchesAny(host, this.floor(b.sessionId, this.sessionHosts(b.sessionId)).allowed)) {
          this.#audit("network.host_blocked", "not_private", refs);
          this.#o.sessions.addNote(
            b.sessionId,
            `${host} is an internal host your sandbox doesn't reach: it isn't classified private (outsiders may read what it receives). Use a pack tool for it, or tell the owner; don't retry from the shell.`,
          );
          continue;
        }
        // Allowed, yet refused: not something a tap can fix (a deny rule, a port), so no card.
        this.#audit("network.host_blocked", "already_allowed", refs);
        continue;
      }
      const last = lastHostRequestAt(this.#o.db, host);
      const now = this.#now();
      if (last && now.getTime() - Date.parse(last) < (this.#o.intervalMs ?? HOST_CARD_INTERVAL_MS)) {
        this.#audit("network.host_blocked", "rate_limited", refs);
        continue;
      }
      const requestId = this.#o.newId?.() ?? `host_${randomBytes(8).toString("hex")}`;
      insertHostRequest(this.#o.db, {
        requestId,
        host,
        sessionId: b.sessionId,
        source: b.source,
        createdAt: now.toISOString(),
      });
      const limit: CardLimit = credentialed
        ? "credentialed"
        : this.#tainted(b.sessionId)
          ? "tainted"
          : undefined;
      await sendOwnerCard({
        db: this.#o.db,
        owner: this.#o.owner,
        purpose: "host",
        refId: requestId,
        choices: limit ? TAINTED_CHOICES : HOST_CHOICES,
        now: () => now,
        render: (token) =>
          card(host, b.source, token, limit, hostsKeyOf(this.#o.configFile), this.#warned(b.sessionId)),
        onSent: (sent) => setHostRequestCard(this.#o.db, requestId, sent.chatId, sent.messageId),
        audit: {
          log: this.#o.audit,
          kind: "network.host_blocked",
          failed: { refs: { ...refs, requestId } },
          sent: {
            refs: (sent) => ({
              ...refs,
              requestId,
              messageId: sent.messageId,
              ...(credentialed ? { kind: "credentialed" } : {}),
            }),
          },
        },
      });
    }
  }

  /** The owner's click on a host card; the intake already checked the owner and the token. */
  async decide(i: { requestId: string; choice: string; by: string }): Promise<void> {
    const refs = { requestId: i.requestId, choice: i.choice };
    const req = checkOwnerTap({
      row: getHostRequest(this.#o.db, i.requestId),
      pending: (r) => r.status === "pending",
      choice: i.choice,
      choices: HOST_CHOICES,
      audit: { log: this.#o.audit, kind: "network.host_decision", by: i.by, refs: () => refs },
    });
    if (!req) return;
    const choice = i.choice as HostChoice;
    const at = this.#now();
    const r = { ...refs, host: req.host, sessionId: req.sessionId, source: req.source };
    // Decided again with the session's state now (safeguards §3): a session marked since the card was sent
    // gets no lasting allow, whatever the card offered.
    if (choice !== "deny" && this.#tainted(req.sessionId)) {
      decideHostRequest(this.#o.db, req.requestId, "denied", i.by, at);
      this.#audit("network.host_allowed", "refused_tainted", r, "the session read outside content", i.by);
      this.#o.sessions.addNote(
        req.sessionId,
        `${req.host} stays blocked: this session has read outside content, so no host is allowed for it. Say what you couldn't reach.`,
      );
      await this.#resolve(
        req,
        `Not allowed: the session read outside content since this card was sent, so ${req.host} isn't allowed for it`,
        "denied",
      );
      return;
    }
    // A credentialed host (safeguards §3) is never allowed, whatever the card or the token said.
    if (choice !== "deny" && this.#isCredentialed(req.host)) {
      decideHostRequest(this.#o.db, req.requestId, "denied", i.by, at);
      this.#audit(
        "network.host_allowed",
        "refused_credentialed",
        r,
        "the host takes the owner's login",
        i.by,
      );
      this.#o.sessions.addNote(
        req.sessionId,
        `${req.host} stays blocked: it takes the owner's own login, so no session's sandbox reaches it. Use a pack tool for it.`,
      );
      await this.#resolve(
        req,
        `Not allowed: ${req.host} is a credentialed host (sessions.hostKinds.credentialed), reached only through pack tools`,
        "denied",
      );
      return;
    }
    let resolved: string;
    let outcome: ApprovalOutcome = "approved";
    if (choice === "allow_all") {
      try {
        const { added, key } = addInternalHost(this.#o.configFile, req.host);
        if (!this.#internal.includes(req.host)) this.#internal.push(req.host);
        if (!this.#private.includes(req.host)) this.#private.push(req.host);
        decideHostRequest(this.#o.db, req.requestId, "allowed_all", i.by, at);
        this.#audit(
          "network.host_allowed",
          "allowed_all",
          { ...r, file: this.#o.configFile, added, key: `sessions.${key}` },
          undefined,
          i.by,
        );
      } catch (err) {
        const why = (err as Error).message.slice(0, 300);
        this.#audit("network.host_allowed", "failed", { ...r, file: this.#o.configFile }, why, i.by);
        await this.#resolve(req, `Not changed: config.yaml could not be updated (${why})`, "cancelled");
        return;
      }
      this.#o.sessions.addNote(
        req.sessionId,
        `The owner allowed ${req.host} for every session (added to the internal hosts). Your sandbox has it from your next turn: retry what was blocked.`,
      );
      this.#o.sessions.widened(req.sessionId);
      resolved = `Allowed for sessions: ${req.host} is now an internal host`;
    } else if (choice === "allow_session") {
      decideHostRequest(this.#o.db, req.requestId, "allowed_session", i.by, at);
      this.#audit("network.host_allowed", "allowed_session", r, undefined, i.by);
      this.#o.sessions.addNote(
        req.sessionId,
        `The owner allowed ${req.host} for this session only. Your sandbox has it from your next turn: retry what was blocked.`,
      );
      this.#o.sessions.widened(req.sessionId);
      resolved = `Allowed for this session only: ${req.host}`;
    } else {
      decideHostRequest(this.#o.db, req.requestId, "denied", i.by, at);
      this.#audit("network.host_allowed", "denied", r, undefined, i.by);
      this.#o.sessions.addNote(
        req.sessionId,
        `The owner denied access to ${req.host}. Don't retry it; say what you couldn't reach.`,
      );
      resolved = `Denied: ${req.host}`;
      outcome = "denied";
    }
    await this.#resolve(req, resolved, outcome);
  }

  /** Whether a credentialed pattern covers the host: as loaded at start, or as config.yaml says now. */
  #isCredentialed(host: string): boolean {
    return (
      coveredBy(host, this.#credentialed) ||
      coveredBy(host, readHostKinds(this.#o.configFile).credentialed ?? [])
    );
  }

  /** Edits the card to its outcome, with no buttons and a token dead on issue. */
  async #resolve(req: HostRequest, resolved: string, outcome: ApprovalOutcome): Promise<void> {
    const out = this.#o.out;
    if (!out || req.chatId === undefined || req.messageId === undefined) return;
    await resolveOwnerCard({
      db: this.#o.db,
      out,
      purpose: "host",
      refId: req.requestId,
      chatId: req.chatId,
      messageId: req.messageId,
      now: this.#now(),
      render: (token) =>
        card(
          req.host,
          req.source,
          token,
          this.#limit(req),
          hostsKeyOf(this.#o.configFile),
          this.#warned(req.sessionId),
        ),
      resolved,
      outcome,
      dmWith: this.#o.ownerId(),
      log: (why) => this.#log(`card ${req.messageId} not resolved: ${why}`),
    });
  }

  #limit(req: HostRequest): CardLimit {
    if (coveredBy(req.host, this.#credentialed)) return "credentialed";
    return this.#tainted(req.sessionId) ? "tainted" : undefined;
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
    this.#o.log?.(`host access: ${message}`);
  }
}

/**
 * A blocked-host card; `hostsKey` is the internal hosts' key as config.yaml has it (`sessions.…`); `warned`:
 * a clean card for a session that read outside content (owner decision 2026-12-13), its first line saying so.
 */
function card(
  host: string,
  source: string,
  token: CardToken,
  limit: CardLimit,
  hostsKey: string,
  warned = false,
): OutboundMessage & {
  form: "approval";
} {
  if (limit === "credentialed")
    return {
      form: "approval",
      title: "A session was refused a credentialed host",
      summary: `A session tried to reach \`${host}\` (from \`${source}\`), a host that takes your own login.`,
      action: host,
      reasons: [
        "It is listed under sessions.hostKinds.credentialed, so no allow is offered: in a session's sandbox, any process could call it with the login a CLI keeps in your home, around every command rule.",
        "Sessions reach it only through pack tools, which run each call behind their own proxy.",
      ],
      token,
      buttons: TAINTED_BUTTONS,
    };
  if (limit === "tainted")
    return {
      form: "approval",
      title: "A session was refused a host",
      summary: `A session tried to reach \`${host}\` (from \`${source}\`), which isn't in the internal hosts.`,
      action: host,
      reasons: [
        "This session read outside content, so no allow is offered: its sandbox can't be widened for one call, and a lasting allow could carry what it read out.",
        `If this host is needed, add it to ${hostsKey} at the terminal, or ask in a fresh session.`,
      ],
      token,
      buttons: TAINTED_BUTTONS,
    };
  return {
    form: "approval",
    title: "A session was refused a host",
    summary: `${warned ? `${HOST_FROM_OUTSIDE}\n` : ""}A session tried to reach \`${host}\` (from \`${source}\`), which isn't in the internal hosts.`,
    action: host,
    reasons: [
      `Allow for sessions: added to ${hostsKey} in config.yaml as a private host (sessions.hostKinds.private), for every session from now on.`,
      "Allow for this session: this session only, until it ends.",
      "Allow only a host outsiders can't read: a package registry, code host or SaaS API where others can receive data belongs in sessions.hostKinds.multiTenant, reached through pack tools.",
    ],
    token,
    buttons: BUTTONS,
  };
}

/**
 * Adds `host` to the internal hosts in the persona's config.yaml, under the key the file has
 * (`sessions.internalHosts`, or its old name `sessions.companyHosts` while the file still uses that: never
 * both), and to `sessions.hostKinds.private`: the YAML document is edited in place (comments kept), the
 * result must pass the PersonaConfig schema, and it replaces the file atomically (a temp file in the same
 * folder, fsynced, renamed over it, the file's mode kept). `added` is false when either key listed the host
 * already; `hosts` is both keys' entries, merged.
 */
export function addInternalHost(
  file: string,
  host: string,
): { added: boolean; key: "internalHosts" | "companyHosts"; hosts: string[] } {
  const c = checkHostPattern(host);
  if (!c.ok) throw new Error(`not a host pattern: ${c.reason}`);
  const kinds = readHostKinds(file);
  if (matchesAny(host, kinds.multiTenant))
    throw new Error(`${host} is listed as multi-tenant in sessions.hostKinds: change that at the terminal`);
  // Safeguards §3: a credentialed host is never private, whatever pattern covers it.
  if (coveredBy(host, kinds.credentialed ?? []))
    throw new Error(
      `${host} is listed as credentialed in sessions.hostKinds: it is reached only through pack tools`,
    );
  const r = addInternalHostItem(file, host);
  // The owner's tap says outsiders can't read it (safeguards §3): the sandbox may reach it.
  addPersonaConfigItem(file, ["sessions", "hostKinds", "private"], host);
  return { added: r.added, key: r.key, hosts: [...r.after.sessions.internalHosts] };
}

/** `sessions` as config.yaml holds it now (undefined when the file is missing or invalid). */
function readSessions(file: string): PersonaConfig["sessions"] | undefined {
  try {
    return PersonaConfig.parse(parseYaml(readFileSync(file, "utf8")) ?? {}).sessions;
  } catch {
    return undefined;
  }
}

/** `sessions.hostKinds` as config.yaml holds it now (empty when the file is missing). */
function readHostKinds(file: string): HostKinds {
  return readSessions(file)?.hostKinds ?? { private: [], multiTenant: [], credentialed: [] };
}

/** The internal hosts' key as config.yaml has it now, `sessions.` included, for the card's words. */
function hostsKeyOf(file: string): string {
  return `sessions.${internalHostsKey(readSessions(file) ?? {})}`;
}
