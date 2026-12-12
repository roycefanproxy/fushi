// Upgrades (upgrade walkthrough §2.2–§2.7, journeys a–m): `/fushi upgrade [vX.Y.Z|cancel]` from the
// owner's DM. One upgrade at a time, one `upgrades` row each. Prepare first (a scan of GitHub, the checks of
// §2.3, a slot built by `tools/deploy-live.sh prepare` as fushid's own child from GitHub's tarball; nothing
// stops), then the confirm card. When GitHub can't be reached, a release already downloaded and kept here
// is offered on its own card first ([Install vX anyway], journey l 2′). [Upgrade when idle] puts the start hold on (new coding sessions and turns, timed job runs)
// and switches at the first idle moment; at 15 min it asks [Interrupt them] / [Keep waiting], again every
// 15 min, and 2 h after the first question with no answer it cancels itself. [Upgrade now] switches at
// once. The switch writes the one-shot `next` and `state.json`, then a clean shutdown with exit 75; the new
// version runs on trial (./trial.ts). Whichever fushid starts next reports from `state.json`.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import { type CardPlace, sendOwnerCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import { type Db, revokeTokensOf } from "../registry/index.ts";
import { sessionPlace } from "../sessions/manager-helpers.ts";
import type { RunningTurn } from "../sessions/manager-types.ts";
import { hhmm } from "../util/time.ts";
import { every } from "../util/timers.ts";
import {
  deployLockHolder,
  linkTarget,
  listStates,
  readState,
  removeLink,
  samePlace,
  setLink,
  type UpgradeState,
  unreportedState,
  writeState,
} from "./files.ts";
import {
  type Assessment,
  firstSentence,
  type LiveFacts,
  ledgerRow,
  newer,
  type Refusal,
  type Releases,
  type Skipped,
  skippedLines,
} from "./releases.ts";

export const DRAIN_DEADLINE_MS = 15 * 60_000;
export const UNANSWERED_CAP_MS = 2 * 60 * 60_000;
export const CARD_EXPIRY_MS = 24 * 60 * 60_000;
export const TICK_MS = 5_000;
export const TAG_FETCH_EVERY_MS = 60 * 60_000;

export type UpgradeRowState =
  | "preparing"
  | "offered"
  | "draining"
  | "asking"
  | "switching"
  | "trial"
  | "refused"
  | "cancelled"
  | "expired"
  | "done"
  | "not_confirmed"
  | "failed";

const OPEN = ["preparing", "offered", "draining", "asking", "switching", "trial"] as const;
type OpenState = (typeof OPEN)[number];
const isOpen = (s: UpgradeRowState): s is OpenState => (OPEN as readonly string[]).includes(s);

export interface UpgradeRow {
  id: string;
  fromCommit: string;
  fromVersion: string | undefined;
  toTag: string | undefined;
  toCommit: string | undefined;
  direction: "up" | "back" | undefined;
  state: UpgradeRowState;
  step: string | undefined;
  reason: string | undefined;
  mode: "idle" | "now" | undefined;
  slot: string | undefined;
  prepared: Prepared | undefined;
  cardMessageId: string | undefined;
  questionMessageId: string | undefined;
  drainDeadline: string | undefined;
  askedAt: string | undefined;
  requestedAt: string;
}

/** What `tools/deploy-live.sh prepare --json` printed, plus the card's facts. */
export interface Prepared {
  slot: string;
  commit: string;
  describe: string;
  tag: string;
  schema?: number | null;
  floor?: number | null;
  check?: {
    schema?: {
      registry: number;
      code: number;
      floor: number | null;
      new: Array<{ version: number; name: string; kind: string }>;
      canRun: boolean;
    };
  } | null;
  subjects?: string[];
  more?: number;
  tagDate?: string;
  /** Releases newer than this one that a check refused, one card line each (`skippedLines`). */
  skipped?: string[];
}

export type PrepareResult = ({ ok: true } & Prepared) | { ok: false; step: string; reason: string };

// ---- The record ----

interface Row {
  upgrade_id: string;
  from_commit: string;
  from_version: string | null;
  to_tag: string | null;
  to_commit: string | null;
  direction: "up" | "back" | null;
  state: UpgradeRowState;
  step: string | null;
  reason: string | null;
  mode: "idle" | "now" | null;
  slot: string | null;
  prepared: string | null;
  card_message_id: string | null;
  question_message_id: string | null;
  drain_deadline: string | null;
  asked_at: string | null;
  requested_at: string;
}

const fromRow = (r: Row): UpgradeRow => ({
  id: r.upgrade_id,
  fromCommit: r.from_commit,
  fromVersion: r.from_version ?? undefined,
  toTag: r.to_tag ?? undefined,
  toCommit: r.to_commit ?? undefined,
  direction: r.direction ?? undefined,
  state: r.state,
  step: r.step ?? undefined,
  reason: r.reason ?? undefined,
  mode: r.mode ?? undefined,
  slot: r.slot ?? undefined,
  prepared: r.prepared ? (JSON.parse(r.prepared) as Prepared) : undefined,
  cardMessageId: r.card_message_id ?? undefined,
  questionMessageId: r.question_message_id ?? undefined,
  drainDeadline: r.drain_deadline ?? undefined,
  askedAt: r.asked_at ?? undefined,
  requestedAt: r.requested_at,
});

export function getUpgrade(db: Db, id: string): UpgradeRow | undefined {
  const r = db.prepare("SELECT * FROM upgrades WHERE upgrade_id = ?").get(id) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

/** The one upgrade not in a final state, if any. */
export function openUpgrade(db: Db): UpgradeRow | undefined {
  const marks = OPEN.map(() => "?").join(", ");
  const r = db
    .prepare(`SELECT * FROM upgrades WHERE state IN (${marks}) ORDER BY requested_at DESC LIMIT 1`)
    .get(...OPEN) as Row | undefined;
  return r ? fromRow(r) : undefined;
}

type Patch = Partial<{
  to_tag: string;
  to_commit: string;
  direction: "up" | "back";
  state: UpgradeRowState;
  step: string | null;
  reason: string | null;
  mode: "idle" | "now";
  slot: string;
  prepared: string;
  card_message_id: string;
  question_message_id: string | null;
  drain_deadline: string | null;
  asked_at: string | null;
  switched_at: string;
  promoted_at: string;
  finished_at: string;
  reported_at: string;
}>;

function update(db: Db, id: string, patch: Patch): void {
  const keys = Object.keys(patch) as Array<keyof Patch>;
  if (keys.length === 0) return;
  db.prepare(`UPDATE upgrades SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE upgrade_id = ?`).run(
    ...keys.map((k) => patch[k] ?? null),
    id,
  );
}

// ---- The orchestrator ----

export interface LiveRelease {
  /** The folder this fushid runs from. */
  root: string;
  /** Its full commit (40) or at least 12 characters. */
  commit: string;
  /** `v0.2.0`, or `dev <commit>`. */
  version: string;
  /** Its release tag, when it is one. */
  tag?: string;
}

export interface UpgradesOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  home: string;
  appDir: string;
  live: LiveRelease;
  /** The live code's schema and the registry's floor. */
  schema: () => { code: number; floor: number | undefined };
  /** The releases of FUSHI's GitHub repo (`upgrade.github`), or why there are none. */
  releases: () => Releases | string;
  /** A line about config that is no longer used (`upgrade.repo`), said at each `/fushi upgrade`. */
  staleConfig?: () => string | undefined;
  /** `tools/deploy-live.sh prepare --json <tag>` as fushid's child, its output logged to `log`. */
  prepare: (tag: string, log: string) => Promise<PrepareResult>;
  sessions: { running(): RunningTurn[]; setStartHold(reason: string | undefined): void };
  starter?: { holdReleased(): void; setupRunning(): boolean };
  scheduler?: { holdReleased(): void };
  owner: {
    send(m: OutboundMessage): Promise<{ ok: boolean; sent?: { chatId: string; messageId: string } }>;
    sendCard(
      build: (chatId: string) => OutboundMessage,
    ): Promise<{ ok: boolean; sent?: { chatId: string; messageId: string } }>;
    chatId(): string | undefined;
  };
  out: {
    edit(
      chatId: string,
      messageId: string,
      m: OutboundMessage,
      o: { dmWith: string },
    ): Promise<{ ok: boolean; reason?: string }>;
  };
  ownerId: () => string;
  /** The clean shutdown with exit 75. */
  restart: (refs: Record<string, unknown>) => void;
  /** The daemon's state and start, for `/fushi status`. */
  daemon: () => { state: string; startedAt: Date };
  /** True while this fushid is on trial. */
  onTrial: () => boolean;
  /** Why no upgrade now because of a config change written and not yet confirmed, or undefined. */
  configPending?: () => string | undefined;
  logDir: string;
  now?: () => Date;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  newId?: () => string;
  log?: (message: string) => void;
}

const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const short = (c: string | undefined) => (c ?? "").slice(0, 7);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** `2026-11-18 09:12`, this machine's local time. */
const at = (iso: string | undefined) => {
  const d = iso ? new Date(iso) : undefined;
  if (!d || Number.isNaN(d.getTime())) return "unknown";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hhmm(d)}`;
};

/**
 * What the last scan of GitHub says about releases newer than live (`/fushi status`, `daemon.status`): the
 * one `/fushi upgrade` would offer, or why the newest can't be installed, and the newer tags off main, named
 * and never offered. From `Releases.pick`, so every per-tag check of an upgrade applies.
 */
export interface ReleaseCheck {
  checkedAt?: string;
  available?: string;
  refused?: string;
  notOnMain: Array<{ tag: string; commit: string }>;
}

/**
 * Refusals `/fushi status` doesn't name: a withdrawn or unpublished Release is meant not to be installed (or
 * isn't released yet), and the others aren't releases at all.
 */
const UNNAMED: ReadonlySet<Refusal> = new Set<Refusal>([
  "withdrawn",
  "unreleased",
  "live",
  "lightweight",
  "pre_release",
  "not_semver",
]);

/**
 * "v0.3.1 (b71e0a4) is newer but isn't on main"; two or three are listed ("v0.3.2 (…) and v0.3.1 (…) are
 * newer but aren't on main"), then "and N more".
 */
function offMainWords(off: ReadonlyArray<{ tag: string; commit: string }>): string {
  const names = off.slice(0, 3).map((s) => `${s.tag} (${short(s.commit)})`);
  if (off.length > 3) names.push(`${off.length - 3} more`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const one = off.length === 1;
  return `${list} ${one ? "is" : "are"} newer but ${one ? "isn't" : "aren't"} on main`;
}

/**
 * `/fushi status`'s words for a release check: "v0.3.0 available (checked 16:00) · `/fushi upgrade`", why
 * the newest can't be installed, or "newest release (checked 16:00)"; then the newer tags off main, named.
 */
export function releaseWords(c: ReleaseCheck): string[] {
  if (!c.checkedAt) return ["releases not checked yet"];
  const when = ` (checked ${hhmm(new Date(c.checkedAt))})`;
  const out = c.available
    ? [`${c.available} available${when}`, "`/fushi upgrade`"]
    : c.refused
      ? [`${c.refused}${when}`]
      : [`newest release${when}`];
  if (c.notOnMain.length > 0) out.push(`${offMainWords(c.notOnMain)}: not offered`);
  return out;
}

export class Upgrades {
  readonly #o: UpgradesOptions;
  readonly #now: () => Date;
  #stopTimer: (() => void) | undefined;
  #hold: string | undefined;
  #lastTagFetch: number | undefined;
  /** The last release check, refreshed after each hourly scan and each `/fushi status`. */
  #releaseCheck: ReleaseCheck | undefined;
  #closed = false;
  #busy = false;
  #reported = false;
  #preparing: Promise<void> | undefined;

  constructor(o: UpgradesOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  // ---- Lifecycle ----

  /**
   * At start, after the sessions reconciled: what the last switch came to (§2.7 Report), an upgrade a
   * crash or restart left draining cancelled (§2.6), then the tick.
   */
  async atStart(): Promise<void> {
    this.#stopTimer = every(TICK_MS, () => this.tick(), {
      setInterval: this.#o.setInterval,
      clearInterval: this.#o.clearInterval,
    });
  }

  /**
   * The chat adapter connected (once per process): the lines a start owes, sent only now so none is lost
   * (§2.7 Report): an upgrade a restart left draining, the last switch's outcome (`reportedAt` written once
   * the line is out), and any `switching` or `trial` row this start isn't the trial of.
   */
  async connected(): Promise<void> {
    if (this.#reported) return;
    this.#reported = true;
    const open = openUpgrade(this.#o.db);
    if (open && (open.state === "draining" || open.state === "asking" || open.state === "preparing")) {
      this.#finish(open.id, "cancelled", { reason: "restart" });
      this.#audit("upgrade.cancelled", "cancelled", { id: open.id, by: "restart" });
      await this.#say(
        `The upgrade to ${open.toTag ?? "a new version"} was cancelled: FUSHI restarted. \`/fushi upgrade\` to try again.`,
      );
    }
    await this.#reportSwitch();
    this.#closeStuck();
  }

  /**
   * A `switching` or `trial` row left open when this start isn't that trial (a restore of a backup taken
   * mid-switch, a crash between the trial's promotion and its record): done when this start runs its
   * commit, else not confirmed. Otherwise it would block every later upgrade.
   */
  #closeStuck(): void {
    const u = openUpgrade(this.#o.db);
    if (!u || (u.state !== "switching" && u.state !== "trial") || this.#o.onTrial()) return;
    const own = this.#o.live.commit;
    const mine = u.toCommit !== undefined && (u.toCommit.startsWith(own) || own.startsWith(u.toCommit));
    if (mine) this.#finish(u.id, "done", { promoted_at: this.#now().toISOString() });
    else this.#finish(u.id, "not_confirmed", { reason: "restart" });
    this.#audit("upgrade.result", mine ? "done" : "not_confirmed", {
      id: u.id,
      outcome: mine ? "done" : "closed_at_start",
    });
  }

  close(): void {
    this.#closed = true;
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }

  /** The open upgrade, for `daemon.status` (a terminal deploy refuses while one is open). */
  openState(): { id: string; state: OpenState; to?: string } | undefined {
    const u = openUpgrade(this.#o.db);
    if (!u || !isOpen(u.state)) return undefined;
    return {
      id: u.id,
      state: u.state,
      ...(u.toTag ? { to: u.toTag } : {}),
    };
  }

  /** The releases of FUSHI's GitHub repo, or why there are none (`releases.fetch`). */
  releases(): Releases | string {
    return this.#o.releases();
  }

  /** The hold's reason while draining ("after the upgrade to v0.3.0"); the starter reads it. */
  holdReason(): string | undefined {
    return this.#hold;
  }

  /** The kill switch went on: an upgrade waiting is cancelled and the hold released (journey i 2″). */
  async stopped(): Promise<void> {
    const u = openUpgrade(this.#o.db);
    if (!u || !["offered", "draining", "asking", "preparing"].includes(u.state)) return;
    this.#finish(u.id, "cancelled", { reason: "stopped" });
    this.#release();
    this.#audit("upgrade.cancelled", "cancelled", { id: u.id, by: "stop" });
    await this.#editCard(u, `Cancelled: FUSHI was stopped. ${this.#o.live.version} stays live.`, "cancelled");
    await this.#say(`Upgrade to ${u.toTag ?? "a new version"} cancelled: FUSHI was stopped.`);
  }

  // ---- The commands ----

  /** `/fushi upgrade [vX.Y.Z|cancel]`: lines go to the DM as it goes; returns the last one. */
  async command(args: readonly string[], by: string): Promise<string> {
    const arg = args[0];
    if (args.length > 1) return "Usage: `/fushi upgrade` · `/fushi upgrade vX.Y.Z` · `/fushi upgrade cancel`";
    if (arg === "cancel") return this.#cancel(by);
    const stale = this.#o.staleConfig?.();
    if (stale) await this.#say(stale);
    const open = openUpgrade(this.#o.db);
    if (open) return this.#alreadyOpen(open, arg);
    if (this.#o.onTrial())
      return `${this.#o.live.version} is on trial (confirming, about a minute). Try again after.`;
    const config = this.#o.configPending?.();
    if (config) return config;
    if (arg !== undefined && !/^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(arg))
      return "Only release tags can be installed (vMAJOR.MINOR.PATCH). An urgent fix is a patch release: tools/release.sh.";
    const pin = arg === undefined ? undefined : arg.startsWith("v") ? arg : `v${arg}`;
    if (pin && pin === this.#o.live.tag) return `${pin} is already live.`;
    if (linkTarget(this.#o.appDir, "next"))
      return "A switch is under way (app/next exists): a deploy from the terminal is running.";
    const releases = this.#o.releases();
    if (typeof releases === "string") return `Upgrades aren't available: ${releases}.`;
    const id = this.#o.newId?.() ?? `u${Date.now().toString(36)}`;
    this.#o.db
      .prepare(
        "INSERT INTO upgrades (upgrade_id, from_commit, from_version, to_tag, state, requested_at) VALUES (?, ?, ?, ?, 'preparing', ?)",
      )
      .run(id, this.#o.live.commit, this.#o.live.version, pin ?? null, this.#now().toISOString());
    this.#audit("upgrade.requested", "requested", { id, ...(pin ? { to: pin } : {}) }, by);
    // Prepare runs apart from the command queue (it can take minutes): `/fushi stop` and `cancel` go on.
    this.#preparing = this.#prepareFlow(id, releases, pin)
      .catch((err: unknown) => {
        this.#finish(id, "failed", { step: "prepare", reason: (err as Error).message.slice(0, 300) });
        return `The upgrade check failed: ${(err as Error).message.slice(0, 300)}. Nothing changed.`;
      })
      .then(async (line) => {
        await this.#say(line);
      });
    return pin ? `Checking ${pin}…` : "Checking for a new version…";
  }

  /** The prepare running (tests wait for it). */
  async settled(): Promise<void> {
    await this.#preparing;
  }

  /** `/fushi status`: from the ledger and the last scan of GitHub; no request. */
  async status(): Promise<string> {
    const d = this.#o.daemon();
    const up = this.#now().getTime() - d.startedAt.getTime();
    const upText =
      up >= 86_400_000
        ? `${Math.floor(up / 86_400_000)} d`
        : up >= 3_600_000
          ? `${Math.floor(up / 3_600_000)} h`
          : `${mins(up)} min`;
    const parts = [`FUSHI ${this.#o.live.version} (${short(this.#o.live.commit)})`, `up ${upText}`, d.state];
    const open = openUpgrade(this.#o.db);
    if (this.#o.onTrial()) parts.push("on trial after an upgrade");
    if (open) parts.push(`upgrade to ${open.toTag ?? "?"}: ${open.state}`);
    else {
      const check = await this.refreshReleaseCheck();
      if (check) parts.push(...releaseWords(check));
    }
    return parts.join(" · ");
  }

  /** The last release check (`daemon.status`): no request, no scan read. */
  releaseCheck(): ReleaseCheck | undefined {
    return this.#releaseCheck;
  }

  /** The release check from the last scan of GitHub, kept for `releaseCheck()`; no request. */
  async refreshReleaseCheck(): Promise<ReleaseCheck | undefined> {
    const releases = this.#o.releases();
    if (typeof releases === "string") return undefined;
    const picked = await releases.pick(this.#facts()).catch(() => undefined);
    const scanned = releases.scannedAt();
    const check: ReleaseCheck = {
      ...(scanned ? { checkedAt: scanned.toISOString() } : {}),
      notOnMain: (picked?.skipped ?? [])
        .filter((s) => s.code === "not_main")
        .map((s) => ({ tag: s.tag.tag, commit: short(s.tag.commit) })),
    };
    if (picked?.kind === "ok") check.available = picked.a.tag.tag;
    else if (picked?.kind === "refused" && !UNNAMED.has(picked.a.code))
      check.refused = firstSentence(picked.a.text);
    this.#releaseCheck = check;
    return check;
  }

  async #cancel(by: string): Promise<string> {
    const u = openUpgrade(this.#o.db);
    if (!u) return "No upgrade is waiting.";
    if (u.state === "switching" || u.state === "trial")
      return `Too late to cancel: switching now. If ${u.toTag} doesn't confirm within a few minutes, FUSHI stays on ${this.#fromName(u)} by itself. To go back afterwards: \`/fushi upgrade ${this.#fromName(u)}\`.`;
    this.#finish(u.id, "cancelled", { reason: "owner" });
    this.#release();
    this.#audit("upgrade.cancelled", "cancelled", { id: u.id, by: "owner" }, by);
    const line = `Cancelled at ${hhmm(this.#now())}. ${this.#o.live.version} stays live.`;
    await this.#editCard(u, line, "cancelled");
    if (u.questionMessageId) await this.#editQuestion(u, "Cancelled.");
    return line;
  }

  #alreadyOpen(u: UpgradeRow, arg: string | undefined): string {
    const to = u.toTag ?? "a new version";
    if (arg !== undefined && arg !== "cancel" && u.toTag && arg.replace(/^v?/, "v") !== u.toTag)
      return `An upgrade to ${to} is open. Cancel it first (\`/fushi upgrade cancel\`).`;
    switch (u.state) {
      case "preparing":
        return `Already checking ${u.toTag ?? "for a new version"}…`;
      case "offered":
        return `An upgrade to ${to} is waiting for your answer (the card above).`;
      case "draining":
      case "asking":
        return `Already upgrading to ${to}: ${this.#waitingLine()}. \`/fushi upgrade cancel\` stops it.`;
      default:
        return `${to} is on trial (confirming, about a minute). Try again after.`;
    }
  }

  // ---- Prepare and the card ----

  #facts(): LiveFacts {
    const s = this.#o.schema();
    return {
      commit: this.#o.live.commit,
      ...(this.#o.live.tag ? { tag: this.#o.live.tag } : {}),
      schema: s.code,
      floor: s.floor,
    };
  }

  async #prepareFlow(id: string, releases: Releases, pin: string | undefined): Promise<string> {
    // Plain `/fushi upgrade`: GitHub's latest Release first, that one tag scanned and checked (about 4
    // requests). Anything else, the full scan as before: a pin, no Release, nothing newer, a refusal (the
    // reply says why, with the newer ones not offered). GitHub unreachable: straight to the offline path.
    let quickFailure: string | undefined;
    if (!pin) {
      const quick = await releases.latest(this.#facts());
      if (quick.kind === "ok") {
        for (const m of quick.moved)
          await this.#say(
            `${m.tag} moved on GitHub (was ${short(m.was)}, now ${short(m.now)}): it won't be installed.`,
          );
        return this.#build(id, releases, quick.a);
      }
      if (quick.unreachable) quickFailure = quick.reason;
    }
    const fetched =
      quickFailure !== undefined
        ? { ok: false as const, reason: quickFailure, moved: [] }
        : await releases.fetch();
    if (fetched.ok) this.#lastTagFetch = this.#now().getTime();
    for (const m of fetched.moved)
      if (m.tag !== pin)
        await this.#say(
          `${m.tag} moved on GitHub (was ${short(m.was)}, now ${short(m.now)}): it won't be installed.`,
        );
    const facts = this.#facts();
    const offline = fetched.ok ? undefined : `Couldn't reach GitHub just now (${fetched.reason})`;
    let a: Assessment | undefined;
    let skipped: Skipped[] = [];
    if (pin) {
      a = await releases.pin(facts, pin);
      if (!a) {
        const why = offline
          ? `${offline}, and the last scan has no ${pin}.`
          : `${pin} isn't a release tag on GitHub (${releases.repo}).`;
        this.#finish(id, "refused", { step: "tag", reason: why });
        return `${why} ${this.#o.live.version} stays live.`;
      }
    } else if (offline) {
      // Journey l 2′: only a release whose download is kept here can go on without GitHub.
      const all = await releases.scan(facts);
      a = newer(
        all.filter((x) => x.ok && releases.downloaded(x.tag.commit)).map((x) => x.tag),
        facts.tag,
      ).map((t) => all.find((x) => x.tag === t) as Assessment)[0];
      if (!a) {
        this.#finish(id, "refused", { step: "fetch", reason: fetched.reason ?? "unreachable" });
        return `${offline}, and no newer release is downloaded here. ${this.#o.live.version} stays live; \`/fushi upgrade\` again once GitHub is back.`;
      }
    } else {
      const picked = await releases.pick(facts);
      if (picked.kind === "none") {
        this.#finish(id, "refused", { step: "tag", reason: "none newer" });
        return this.#noneLine(picked.skipped);
      }
      a = picked.a;
      skipped = picked.skipped;
    }
    if (!a.ok) {
      this.#finish(id, "refused", { step: "tag", reason: a.code });
      this.#audit("upgrade.refused", "refused", { id, step: "tag", reason: a.code });
      return [a.text, ...skippedLines(skipped)].join("\n");
    }
    if (offline) {
      const d = releases.downloaded(a.tag.commit);
      if (!d) {
        this.#finish(id, "refused", { step: "fetch", reason: fetched.reason ?? "unreachable" });
        return `${offline}, and ${a.tag.tag} isn't downloaded here, so it can't be installed now. ${this.#o.live.version} stays live; \`/fushi upgrade\` again once GitHub is back.`;
      }
      update(this.#o.db, id, {
        to_tag: a.tag.tag,
        to_commit: a.tag.commit,
        direction: a.direction,
        state: "offered",
        step: "offline",
        reason: fetched.reason ?? "unreachable",
      });
      this.#audit("upgrade.offline", "offered", { id, to: a.tag.tag });
      await this.#sendOfflineCard(getUpgrade(this.#o.db, id) as UpgradeRow);
      return "";
    }
    return this.#build(id, releases, a, skipped);
  }

  /**
   * `/fushi upgrade` with nothing above live to install: "v0.3.0 is live and is the newest release", or,
   * when the only newer tags are off main, "v0.3.1 (b71e0a4) is newer but isn't on main".
   */
  #noneLine(skipped: readonly Skipped[]): string {
    const live = this.#o.live.version;
    const off = skipped
      .filter((s) => s.code === "not_main")
      .map((s) => ({ tag: s.tag.tag, commit: s.tag.commit }));
    if (off.length === 0) return `${live} is live and is the newest release (checked just now).`;
    return `${offMainWords(off)}. Only commits on main are installed; ${live} stays live (checked just now).`;
  }

  /** Prepare (the slot, from GitHub or the kept download), then the confirm card. */
  async #build(
    id: string,
    releases: Releases,
    a: Extract<Assessment, { ok: true }>,
    skipped: readonly Skipped[] = [],
  ): Promise<string> {
    const tag = a.tag;
    update(this.#o.db, id, { to_tag: tag.tag, to_commit: tag.commit, direction: a.direction });
    const started = this.#now().getTime();
    const log = `${this.#o.logDir}/${id}.log`;
    const p = await this.#o.prepare(tag.tag, log);
    if (!p.ok) {
      this.#finish(id, "refused", { step: p.step, reason: p.reason });
      this.#audit("upgrade.refused", "refused", { id, step: p.step });
      return `${tag.tag} can't go live: ${p.reason} Nothing changed; ${this.#o.live.version} stays live.${p.step === "check" ? " Fix it, then `/fushi upgrade` again." : ""} Log: ${log}`;
    }
    const subj =
      a.direction === "back"
        ? await releases.subjects(tag.commit, this.#o.live.commit)
        : await releases.subjects(this.#o.live.commit, tag.commit);
    const prepared: Prepared = {
      ...p,
      ...(subj ? { subjects: subj.lines, more: subj.more } : {}),
      ...(tag.date ? { tagDate: tag.date } : {}),
      ...(skipped.length > 0 ? { skipped: skippedLines(skipped) } : {}),
    };
    const schema = prepared.check?.schema;
    this.#audit("upgrade.prepared", "prepared", {
      id,
      to: tag.tag,
      ...(schema ? { schemaFrom: schema.registry, schemaTo: schema.code } : {}),
      ...(prepared.floor != null ? { floor: prepared.floor } : {}),
      ms: this.#now().getTime() - started,
    });
    if (getUpgrade(this.#o.db, id)?.state !== "preparing") return "";
    update(this.#o.db, id, { state: "offered", slot: p.slot, prepared: JSON.stringify(prepared) });
    const u = getUpgrade(this.#o.db, id) as UpgradeRow;
    await this.#sendCard(u);
    return "";
  }

  /** [Install vX anyway]: the offline card's release, checked again from the last scan, then prepared. */
  async #anyway(id: string): Promise<string> {
    const u = getUpgrade(this.#o.db, id);
    const releases = this.#o.releases();
    if (!u?.toTag || typeof releases === "string") return "";
    const a = await releases.pin(this.#facts(), u.toTag);
    if (!a?.ok) {
      this.#finish(id, "refused", { step: "tag", reason: a && !a.ok ? a.code : "gone" });
      return a && !a.ok ? a.text : `${u.toTag} is no longer in the last scan. Nothing changed.`;
    }
    return this.#build(id, releases, a);
  }

  /** Journey l 2′: GitHub can't be reached; the release kept here, its commit and dates. */
  #offlineMessage(
    u: UpgradeRow,
    token: CardToken,
    buttons: CardButton[],
    resolved?: string,
    outcome?: "approved" | "denied" | "cancelled",
  ): OutboundMessage {
    const d =
      typeof this.#o.releases() === "string"
        ? undefined
        : (this.#o.releases() as Releases).downloaded(u.toCommit ?? "");
    const seen = u.toTag ? ledgerRow(this.#o.db, u.toTag)?.firstSeenAt : undefined;
    return {
      form: "approval",
      title: `GitHub can't be reached: install ${u.toTag} anyway?`,
      summary: `${u.toTag} · ${short(u.toCommit)}`,
      action: [
        `Couldn't reach GitHub just now (${u.reason ?? "unreachable"}).`,
        `${u.toTag} (${short(u.toCommit)}) is downloaded here: first seen ${at(seen)}, downloaded ${at(d?.downloadedAt)}.`,
      ].join("\n"),
      reasons: [
        `Its checks (annotated, on main, not moved, a published GitHub Release, the schema floor) passed on the last scan of GitHub; a newer release can't be seen until GitHub is back. Live: ${this.#fromName(u)}.`,
      ],
      token,
      buttons,
      ...(resolved ? { resolved } : {}),
      ...(outcome ? { outcome } : {}),
    };
  }

  async #sendOfflineCard(u: UpgradeRow): Promise<void> {
    const buttons: CardButton[] = [
      { label: `Install ${u.toTag} anyway`, choice: "install_anyway", style: "primary" },
      { label: "Cancel", choice: "cancel" },
    ];
    await this.#ownerCard(
      u.id,
      buttons,
      (token) => this.#offlineMessage(u, token, buttons),
      (sent) => update(this.#o.db, u.id, { card_message_id: sent.messageId }),
    );
  }

  #fromName(u: UpgradeRow): string {
    return u.fromVersion ?? short(u.fromCommit);
  }

  #title(u: UpgradeRow): string {
    return u.direction === "back"
      ? `Back to ${u.toTag} from ${this.#fromName(u)}`
      : `Upgrade FUSHI: ${this.#fromName(u)} → ${u.toTag}`;
  }

  /** "coding "split the router" · 38 min · running `pnpm test`", "group thread … · waiting on your approval". */
  #turnLine(t: RunningTurn): string {
    const where = sessionPlace({ profile: t.profile, label: t.label });
    const what = t.job ? `job run in ${where}` : where;
    const parts = [what];
    if (t.since !== undefined) parts.push(`${mins(this.#now().getTime() - t.since)} min`);
    if (t.waiting) parts.push(`**waiting on your approval**${t.step ? ` (${t.step})` : ""}`);
    else if (t.step) parts.push(`running ${t.step}`);
    if (!t.turn && t.background > 0) return `background: ${parts.join(" · ")}`;
    return parts.join(" · ");
  }

  #running(): RunningTurn[] {
    return this.#o.sessions.running();
  }

  #waitingLine(): string {
    const r = this.#running();
    if (r.length === 0) return this.#o.starter?.setupRunning() ? "waiting for a setup step" : "nothing runs";
    return `waiting for ${plural(r.length, "turn")} (${r.map((t) => this.#turnLine(t)).join("; ")})`;
  }

  #cardMessage(
    u: UpgradeRow,
    token: CardToken,
    buttons: CardButton[],
    resolved?: string,
    outcome?: "approved" | "denied" | "cancelled",
  ): OutboundMessage {
    if (u.step === "offline" && !u.slot) return this.#offlineMessage(u, token, buttons, resolved, outcome);
    const p = u.prepared;
    const reasons: string[] = [];
    const running = this.#running();
    reasons.push(
      `Running now: ${running.length === 0 ? "nothing" : `(${running.length}) ${running.map((t) => this.#turnLine(t)).join("; ")}`}`,
    );
    const schema = p?.check?.schema;
    if (schema) {
      const steps = schema.new.filter((m) => m.kind !== "history");
      const contract = steps.filter((m) => m.kind === "contract");
      if (steps.length === 0) reasons.push("Schema: no migration.");
      else
        reasons.push(
          `Schema: ${plural(steps.length, contract.length > 0 ? "migration" : "migration")} (${steps.map((m) => `${m.version}, ${m.kind}`).join("; ")}). ${
            contract.length > 0
              ? `After this, going back below the release with schema ${schema.floor} needs a restore at the terminal.`
              : `${this.#fromName(u)} can still run on it.`
          }`,
        );
      if (u.direction === "back")
        reasons.push(
          `${u.toTag} runs on the current registry (schema ${schema.registry}, floor ${schema.floor}); no restore.`,
        );
    }
    reasons.push(
      "Down for about a minute, then on trial for a minute; messages sent meanwhile are answered after.",
    );
    const subjects = p?.subjects ?? [];
    const head =
      u.direction === "back"
        ? `${plural(subjects.length + (p?.more ?? 0), "change")} removed`
        : `${plural(subjects.length + (p?.more ?? 0), "change")}`;
    const action = [
      `Live: ${this.#fromName(u)} (${short(u.fromCommit)}) · New: ${u.toTag} (${short(u.toCommit)})${p?.tagDate ? `, tagged ${p.tagDate.slice(0, 10)}` : ""}, on main`,
      ...(p?.skipped ?? []),
      ...(p && p.subjects === undefined
        ? ["Changes: GitHub couldn't list them just now."]
        : [
            `${head}:`,
            ...subjects.map((s) => `- ${s}`),
            ...((p?.more ?? 0) > 0 ? [`+ ${p?.more} more`] : []),
          ]),
    ].join("\n");
    return {
      form: "approval",
      title: this.#title(u),
      summary: `${u.toTag} · ${short(u.toCommit)}`,
      action,
      reasons,
      token,
      buttons,
      ...(resolved ? { resolved } : {}),
      ...(outcome ? { outcome } : {}),
    };
  }

  #token(refId: string, chatId: string, choices: string[], ttlMs = CARD_EXPIRY_MS): CardToken {
    return issueCardToken(this.#o.db, {
      purpose: "upgrade",
      refId,
      chatId,
      choices,
      ttlMs,
      now: this.#now(),
    });
  }

  /**
   * An upgrade card to the owner's DM; `onSent` saves where it landed. A card that isn't sent gets the
   * `card_failed` row the other cards write; a send that throws still throws, after its row.
   */
  async #ownerCard(
    refId: string,
    buttons: CardButton[],
    render: (token: CardToken) => OutboundMessage,
    onSent?: (sent: CardPlace) => void,
  ): Promise<void> {
    const refs = { id: refId.replace(/:(q|held)$/, ""), cardId: refId };
    try {
      await sendOwnerCard({
        db: this.#o.db,
        owner: this.#o.owner,
        purpose: "upgrade",
        refId,
        choices: buttons.map((b) => b.choice),
        ttlMs: CARD_EXPIRY_MS,
        now: () => this.#now(),
        render,
        ...(onSent ? { onSent } : {}),
        audit: { log: this.#o.audit, kind: "upgrade.card", failed: { refs } },
      });
    } catch (err) {
      this.#o.audit.write({
        actor: "fushid",
        kind: "upgrade.card",
        decision: "card_failed",
        refs,
        reason: (err as Error).message,
      });
      throw err;
    }
  }

  async #sendCard(u: UpgradeRow): Promise<void> {
    const back = u.direction === "back";
    const buttons: CardButton[] = [
      { label: back ? "Go back when idle" : "Upgrade when idle", choice: "when_idle", style: "primary" },
      { label: back ? "Go back now" : "Upgrade now", choice: "now" },
      { label: "Cancel", choice: "cancel" },
    ];
    await this.#ownerCard(
      u.id,
      buttons,
      (token) => this.#cardMessage(u, token, buttons),
      (sent) => update(this.#o.db, u.id, { card_message_id: sent.messageId }),
    );
  }

  /**
   * The card edited: the line, and `buttons` (with a fresh token) or none. With none, the held notices lose
   * theirs too (#endHeld).
   */
  async #editCard(
    u: UpgradeRow,
    line: string,
    outcome?: "approved" | "denied" | "cancelled",
    buttons: CardButton[] = [],
  ): Promise<void> {
    const chatId = this.#o.owner.chatId();
    if (u.cardMessageId && chatId) {
      const token = this.#token(
        u.id,
        chatId,
        buttons.map((b) => b.choice),
        buttons.length > 0 ? CARD_EXPIRY_MS : 0,
      );
      const r = await this.#o.out.edit(
        chatId,
        u.cardMessageId,
        this.#cardMessage(u, token, buttons, buttons.length > 0 ? undefined : line, outcome),
        { dmWith: this.#o.ownerId() },
      );
      if (r.ok) bindCardToken(this.#o.db, token, u.cardMessageId);
      if (buttons.length > 0) await this.#say(line);
    }
    if (buttons.length === 0) await this.#endHeld(u, line, outcome);
  }

  /**
   * The held notices carry the card's [Upgrade now] [Cancel upgrade]: once the card has no buttons (the
   * switch, a cancel, expiry, a failure), every notice still showing them is edited to the card's line,
   * with no buttons and a token dead on issue, and their tokens stop redeeming, so a client showing an old
   * copy can't cancel a later upgrade. A notice whose edit fails is logged and tried again at the next
   * line; it never holds up the switch.
   */
  async #endHeld(
    u: UpgradeRow,
    line: string,
    outcome: "approved" | "denied" | "cancelled" | undefined,
  ): Promise<void> {
    const refId = `${u.id}:held`;
    revokeTokensOf(this.#o.db, "upgrade", refId, this.#now());
    // Each notice's newest token bound to it: one with choices is a notice not yet ended.
    const open = this.#o.db
      .prepare(
        `SELECT t.chat_id, t.message_id FROM card_tokens t
         WHERE t.purpose = 'upgrade' AND t.ref_id = ? AND t.message_id IS NOT NULL AND t.choices != '[]'
           AND t.rowid = (SELECT max(rowid) FROM card_tokens
                          WHERE purpose = 'upgrade' AND ref_id = t.ref_id AND message_id = t.message_id)
         ORDER BY t.rowid`,
      )
      .all(refId) as Array<{ chat_id: string; message_id: string }>;
    for (const n of open) {
      const token = this.#token(refId, n.chat_id, [], 0);
      try {
        const r = await this.#o.out.edit(
          n.chat_id,
          n.message_id,
          {
            form: "approval",
            title: `Waiting for the upgrade to ${u.toTag}`,
            summary: "New coding work and job runs waited for it.",
            action: "",
            reasons: [],
            token,
            buttons: [],
            resolved: line,
            ...(outcome ? { outcome } : {}),
          },
          { dmWith: this.#o.ownerId() },
        );
        if (r.ok) bindCardToken(this.#o.db, token, n.message_id);
        else this.#o.log?.(`upgrade: held notice ${n.message_id} not edited: ${r.reason}`);
      } catch (err) {
        this.#o.log?.(`upgrade: held notice ${n.message_id} not edited: ${(err as Error).message}`);
      }
    }
  }

  async #editQuestion(u: UpgradeRow, line: string): Promise<void> {
    const chatId = this.#o.owner.chatId();
    if (!u.questionMessageId || !chatId) return;
    const token = this.#token(`${u.id}:q`, chatId, [], 0);
    await this.#o.out.edit(chatId, u.questionMessageId, this.#question(u, token, [], line), {
      dmWith: this.#o.ownerId(),
    });
  }

  #question(u: UpgradeRow, token: CardToken, buttons: CardButton[], resolved?: string): OutboundMessage {
    const r = this.#running();
    return {
      form: "approval",
      title: "Still waiting to upgrade",
      summary: `to ${u.toTag}`,
      action: `${plural(r.length, "turn")} still running: ${r.map((t) => this.#turnLine(t)).join("; ") || "none"}.`,
      reasons: [
        "Nothing is interrupted without your tap. With no answer, I ask again every 15 minutes and cancel after 2 hours.",
      ],
      token,
      buttons,
      ...(resolved ? { resolved, outcome: "cancelled" as const } : {}),
    };
  }

  // ---- Card taps (the intake checked the owner and redeemed the token) ----

  click(i: { cardId: string; choice: string; by: string }): void {
    void this.#click(i).catch((err: unknown) =>
      this.#o.log?.(`upgrade: card ${i.cardId}: ${(err as Error).message}`),
    );
  }

  async #click(i: { cardId: string; choice: string; by: string }): Promise<void> {
    const id = i.cardId.replace(/:(q|held)$/, "");
    const u = getUpgrade(this.#o.db, id);
    if (!u) return;
    if (i.cardId.endsWith(":held") && u.state !== "draining" && u.state !== "asking") {
      // A held notice's tap from before its upgrade ended (#endHeld): its Cancel would hit a later upgrade.
      this.#o.audit.write({
        actor: i.by,
        kind: "upgrade.card",
        decision: "ignored",
        refs: { id, choice: i.choice },
        reason: "decided already",
      });
      await this.#say(
        `That notice's upgrade to ${u.toTag ?? "a new version"} isn't waiting any more, so nothing changed.`,
      );
      return;
    }
    this.#audit("upgrade.card", i.choice, { id }, i.by);
    if (i.choice === "cancel") {
      await this.#say(await this.#cancel(i.by));
      return;
    }
    if (i.choice === "install_anyway" && u.state === "offered" && u.step === "offline") {
      await this.#editCard(u, `Installing ${u.toTag} from the kept download…`, "approved");
      update(this.#o.db, id, { state: "preparing", step: null, reason: null });
      this.#preparing = this.#anyway(id)
        .catch((err: unknown) => {
          this.#finish(id, "failed", { step: "prepare", reason: (err as Error).message.slice(0, 300) });
          return `The upgrade check failed: ${(err as Error).message.slice(0, 300)}. Nothing changed.`;
        })
        .then(async (line) => {
          await this.#say(line);
        });
      return;
    }
    if (i.choice === "when_idle" && u.state === "offered") {
      const deadline = new Date(this.#now().getTime() + DRAIN_DEADLINE_MS);
      update(this.#o.db, id, { state: "draining", mode: "idle", drain_deadline: deadline.toISOString() });
      this.#holdOn(u);
      this.#audit("upgrade.drain", "draining", { id, mode: "idle" });
      const after = getUpgrade(this.#o.db, id) as UpgradeRow;
      const running = this.#running();
      await this.#editCard(
        after,
        running.length === 0
          ? `Upgrading to ${u.toTag} when idle…`
          : `Upgrading to ${u.toTag} when idle: ${this.#waitingLine()}. New coding work and job runs wait meanwhile; conversation goes on.`,
        undefined,
        [
          { label: "Upgrade now", choice: "now" },
          { label: "Cancel", choice: "cancel" },
        ],
      );
      await this.tick();
      return;
    }
    if (
      (i.choice === "now" || i.choice === "interrupt") &&
      ["offered", "draining", "asking"].includes(u.state)
    ) {
      if (u.questionMessageId) await this.#editQuestion(u, "Interrupting them now.");
      await this.#switch(getUpgrade(this.#o.db, id) as UpgradeRow, "now");
      return;
    }
    if (i.choice === "keep_waiting" && u.state === "asking") {
      const deadline = new Date(this.#now().getTime() + DRAIN_DEADLINE_MS);
      update(this.#o.db, id, { state: "draining", drain_deadline: deadline.toISOString() });
      this.#audit("upgrade.kept_waiting", "draining", { id });
      await this.#editQuestion(u, `Waiting. I'll ask again at ${hhmm(deadline)}.`);
    }
  }

  // ---- The drain ----

  #holdOn(u: UpgradeRow): void {
    this.#hold = `after the upgrade to ${u.toTag}`;
    this.#o.sessions.setStartHold(this.#hold);
  }

  #release(): void {
    if (this.#hold === undefined) return;
    this.#hold = undefined;
    this.#o.sessions.setStartHold(undefined);
    this.#o.starter?.holdReleased();
    this.#o.scheduler?.holdReleased();
  }

  /** Idle: no turn (a waiting one counts), no background task, no setup step running (§2.6). */
  idle(): boolean {
    return this.#running().length === 0 && this.#o.starter?.setupRunning() !== true;
  }

  /** Every 5 s, at each turn's end and tap: expiry, the idle switch, the deadline question, the 2 h cap. */
  async tick(): Promise<void> {
    if (this.#closed || this.#busy) return;
    this.#busy = true;
    try {
      const now = this.#now().getTime();
      // The hourly scan of GitHub (one request when nothing is new), for `/fushi status`.
      if (this.#lastTagFetch === undefined || now - this.#lastTagFetch >= TAG_FETCH_EVERY_MS) {
        this.#lastTagFetch = now;
        const r = this.#o.releases();
        // The check `daemon.status` reports follows each scan (from the scan kept when GitHub failed).
        if (typeof r !== "string")
          void r
            .fetch()
            .then(() => this.refreshReleaseCheck())
            .catch(() => undefined);
      }
      const u = openUpgrade(this.#o.db);
      if (!u) return;
      if (u.state === "offered" && now - Date.parse(u.requestedAt) >= CARD_EXPIRY_MS) {
        this.#finish(u.id, "expired", {});
        this.#audit("upgrade.cancelled", "expired", { id: u.id, by: "expired" });
        await this.#editCard(
          u,
          `Expired after 24 hours. ${this.#o.live.version} stays live; \`/fushi upgrade\` when it suits.`,
          "cancelled",
        );
        return;
      }
      if (u.state !== "draining" && u.state !== "asking") return;
      if (this.#hold === undefined) this.#holdOn(u);
      if (this.idle()) {
        await this.#switch(u, "idle");
        return;
      }
      if (u.state === "asking" && u.askedAt && now - Date.parse(u.askedAt) >= UNANSWERED_CAP_MS) {
        this.#finish(u.id, "cancelled", { reason: "unanswered" });
        this.#release();
        this.#audit("upgrade.cancelled", "cancelled", { id: u.id, by: "unanswered" });
        await this.#editQuestion(u, "No answer: cancelled.");
        await this.#editCard(
          u,
          `Cancelled: no answer for 2 hours. ${this.#o.live.version} stays live.`,
          "cancelled",
        );
        await this.#say(
          `No answer for 2 hours, so I cancelled the upgrade to ${u.toTag}; ${this.#o.live.version} stays live. The prepared slot is kept: \`/fushi upgrade\` when it suits.`,
        );
        return;
      }
      if (u.drainDeadline && now >= Date.parse(u.drainDeadline)) await this.#ask(u);
    } finally {
      this.#busy = false;
    }
  }

  async #ask(u: UpgradeRow): Promise<void> {
    const deadline = new Date(this.#now().getTime() + DRAIN_DEADLINE_MS);
    update(this.#o.db, u.id, {
      state: "asking",
      drain_deadline: deadline.toISOString(),
      ...(u.askedAt ? {} : { asked_at: this.#now().toISOString() }),
    });
    this.#audit("upgrade.asked", "asking", { id: u.id, running: this.#running().length });
    if (u.questionMessageId) await this.#editQuestion(u, "Asked again below.");
    const buttons: CardButton[] = [
      { label: "Interrupt them", choice: "interrupt", style: "danger" },
      { label: "Keep waiting", choice: "keep_waiting" },
    ];
    await this.#ownerCard(
      `${u.id}:q`,
      buttons,
      (token) => this.#question(u, token, buttons),
      (sent) => update(this.#o.db, u.id, { question_message_id: sent.messageId }),
    );
  }

  /** A coding session's new turn waits for the upgrade: one line per session (§2.6). */
  async held(sessionLabel: string): Promise<void> {
    await this.#heldCard(`${sessionLabel}: held for the upgrade; it runs after.`);
  }

  /** An approved brief queued behind the hold (journey b 3′). */
  async heldBrief(briefId: string): Promise<void> {
    await this.#heldCard(`Brief ${briefId} approved. It starts after the upgrade.`);
  }

  /** The hold's notices: what waits, the upgrade's state, [Upgrade now] [Cancel upgrade] (§2.6). */
  async #heldCard(what: string): Promise<void> {
    const u = openUpgrade(this.#o.db);
    if (!u || (u.state !== "draining" && u.state !== "asking")) return;
    const buttons: CardButton[] = [
      { label: "Upgrade now", choice: "now" },
      { label: "Cancel upgrade", choice: "cancel" },
    ];
    await this.#ownerCard(`${u.id}:held`, buttons, (token) => ({
      form: "approval",
      title: `Waiting for the upgrade to ${u.toTag}`,
      summary: what,
      action: `${what} The upgrade is ${this.#waitingLine()}.`,
      reasons: ["New coding work and job runs wait for it; conversation goes on."],
      token,
      buttons,
    }));
  }

  // ---- The switch ----

  async #switch(u: UpgradeRow, mode: "idle" | "now"): Promise<void> {
    if (!u.slot || !u.toTag || !u.toCommit) return;
    const interrupted = this.#running().map((t) => this.#turnLine(t));
    const at = this.#now();
    const st: UpgradeState = {
      id: u.id,
      state: "switching",
      from: { commit: u.fromCommit, version: this.#fromName(u), slot: this.#o.live.root },
      to: { tag: u.toTag, commit: u.toCommit, version: u.prepared?.describe ?? u.toTag, slot: u.slot },
      direction: u.direction ?? "up",
      mode,
      switchedAt: at.toISOString(),
      ...(interrupted.length > 0 ? { interrupted } : {}),
      restart: "switch",
    };
    // state.json first, then `next` (§2.7): a start that finds `next` always finds what it is the trial
    // of. Any failure takes `next` away again and changes nothing.
    try {
      const holder = deployLockHolder(this.#o.appDir);
      if (holder !== undefined) throw new Error(`a deploy from the terminal holds the lock (pid ${holder})`);
      if (linkTarget(this.#o.appDir, "next")) throw new Error("app/next exists: another switch is under way");
      if (!existsSync(join(u.slot, "src", "daemon", "main.ts")))
        throw new Error("the prepared slot is gone (pruned since); `/fushi upgrade` prepares it again");
      writeState(this.#o.home, st);
      setLink(this.#o.appDir, "next", u.slot);
    } catch (err) {
      if (samePlace(linkTarget(this.#o.appDir, "next"), u.slot)) removeLink(this.#o.appDir, "next");
      try {
        if (readState(this.#o.home, u.id))
          writeState(this.#o.home, {
            ...st,
            state: "not_confirmed",
            reason: (err as Error).message,
            reportedAt: this.#now().toISOString(),
          });
      } catch {}
      this.#finish(u.id, "failed", { step: "next", reason: (err as Error).message });
      this.#release();
      await this.#editCard(
        u,
        `Couldn't start the switch (${(err as Error).message.slice(0, 200)}). Nothing changed.`,
        "denied",
      );
      return;
    }
    update(this.#o.db, u.id, { state: "switching", mode, switched_at: at.toISOString() });
    this.#audit("upgrade.switch", "switching", { id: u.id, mode, interrupted: interrupted.length });
    await this.#editCard(
      u,
      interrupted.length > 0
        ? `Upgrading now. ${plural(interrupted.length, "turn")} ${interrupted.length === 1 ? "is" : "are"} interrupted and resume after the switch.`
        : `Switching to ${u.toTag} now. Back in about a minute.`,
      "approved",
    );
    this.#o.restart({ id: u.id });
  }

  // ---- Reports ----

  /** The trial promoted itself: the row, the card and the DM line (journey a 12). */
  async promoted(st: UpgradeState): Promise<void> {
    const u = getUpgrade(this.#o.db, st.id);
    const at = st.promotedAt ?? this.#now().toISOString();
    if (u && isOpen(u.state)) this.#finish(u.id, "done", { promoted_at: at });
    const down = st.downMs !== undefined ? `; down ${Math.round(st.downMs / 1000)} s` : "";
    const resumed = st.interrupted?.length
      ? ` Resumed ${plural(st.interrupted.length, "interrupted turn")}: ${st.interrupted.join("; ")}.`
      : "";
    if (u) await this.#editCard(u, `✓ Live: ${st.to.version} since ${hhmm(new Date(at))}`, "approved");
    if (await this.#say(`Live is now ${st.to.version} (was ${st.from.version}${down}).${resumed}`))
      writeState(this.#o.home, { ...st, reportedAt: this.#now().toISOString() });
  }

  /** Any start: the newest unreported switch (§2.7 Report). The trial reports its own promotion. */
  async #reportSwitch(): Promise<void> {
    const st = unreportedState(this.#o.home);
    if (!st) return;
    const own = this.#o.live.commit;
    const mine = st.to.commit.startsWith(own) || own.startsWith(st.to.commit);
    if (mine && this.#o.onTrial()) {
      const u = getUpgrade(this.#o.db, st.id);
      if (u) {
        update(this.#o.db, u.id, { state: "trial" });
        await this.#editCard(u, `${st.to.version} is up; confirming (about a minute)…`);
      }
      return;
    }
    const now = this.#now();
    if (mine && st.state === "promoted") {
      await this.promoted(st);
      return;
    }
    if (mine) {
      // The new version, not on trial: it promoted itself and died before recording it (current is its
      // slot), or it became current another way. Its row is done; nothing to say.
      const u = getUpgrade(this.#o.db, st.id);
      if (u && isOpen(u.state)) this.#finish(u.id, "done", { promoted_at: now.toISOString() });
      writeState(this.#o.home, { ...st, reportedAt: now.toISOString() });
      return;
    }
    const used = samePlace(linkTarget(this.#o.appDir, "next.used"), st.to.slot);
    let line: string;
    let reason: string;
    if (st.state === "switching" && !used) {
      reason = "it never started (the machine restarted before it did)";
      line = `The upgrade to ${st.to.version} stopped before ${st.to.version} started (the machine restarted). Still on ${this.#o.live.version}. \`/fushi upgrade\` to try again.`;
    } else {
      reason =
        st.reason ??
        (st.state === "promoted"
          ? "it promoted itself, but this start runs the old version"
          : "it stopped before confirming (a crash, a refused start, or the machine restarted during its trial)");
      const down = mins(now.getTime() - Date.parse(st.switchedAt));
      line = `${st.to.version} didn't confirm: ${reason}. Still on ${this.#o.live.version} (down ${down} min). Log: ${this.#o.logDir.replace(/\/upgrade$/, "")}/fushid.err.log from ${hhmm(new Date(st.switchedAt))}.`;
    }
    const next: UpgradeState = {
      ...st,
      state: st.state === "promoted" ? st.state : "not_confirmed",
      reason,
    };
    writeState(this.#o.home, next);
    const u = getUpgrade(this.#o.db, st.id);
    if (u && isOpen(u.state)) {
      this.#finish(u.id, "not_confirmed", { reason });
      await this.#editCard(
        u,
        `✗ ${st.to.version} didn't confirm; still on ${this.#o.live.version}.`,
        "denied",
      );
      this.#audit("upgrade.result", "not_confirmed", { id: st.id, outcome: "not_confirmed" });
    }
    // Reported only once the line is out: otherwise the next start says it.
    if (await this.#say(line)) writeState(this.#o.home, { ...next, reportedAt: this.#now().toISOString() });
  }

  // ---- Helpers ----

  #finish(
    id: string,
    state: UpgradeRowState,
    patch: Patch & { reason?: string | null; step?: string | null },
  ): void {
    const final = !isOpen(state);
    update(this.#o.db, id, {
      ...patch,
      state,
      ...(final ? { finished_at: this.#now().toISOString(), reported_at: this.#now().toISOString() } : {}),
    });
  }

  /** A line in the owner's DM; true once it is out. */
  async #say(text: string): Promise<boolean> {
    if (!text) return true;
    try {
      return (await this.#o.owner.send({ form: "text", text })).ok;
    } catch (err) {
      this.#o.log?.(`upgrade: DM line not sent: ${(err as Error).message}`);
      return false;
    }
  }

  #audit(kind: string, decision: string, refs: Record<string, unknown>, actor = "fushid"): void {
    this.#o.audit.write({ actor, kind, decision, refs });
  }
}

/**
 * For the resume note after a start (§2.9), taken once at start: why the last fushid shut down, when an
 * upgrade restarted it. The newest `state.json` says so explicitly (`restart`, written by the switch or a
 * trial giving up) and this start marks it seen, so a later restart is a plain "a restart". Undefined
 * otherwise.
 */
export function takeShutdownWhy(home: string, now: Date = new Date()): string | undefined {
  const st = listStates(home)[0];
  if (!st?.restart || st.restartSeenAt) return undefined;
  try {
    writeState(home, { ...st, restartSeenAt: now.toISOString() });
  } catch {}
  return st.restart === "switch"
    ? `an upgrade of FUSHI (${st.from.version} → ${st.to.version})`
    : `a restart of FUSHI after ${st.to.version} didn't confirm (back on ${st.from.version})`;
}

/**
 * The controls card's "Down (upgrade to v0.3.0, 17:21)" (upgrade walkthrough a 7): a restart whose switch
 * (chat or terminal) marked it in the newest state.json, still `switching`; undefined for any other restart.
 */
export function downForSwitch(home: string): string | undefined {
  const st = listStates(home)[0];
  if (st?.state !== "switching" || st.restart !== "switch" || st.restartSeenAt) return undefined;
  return st.direction === "back" ? `going back to ${st.to.version}` : `upgrade to ${st.to.version}`;
}
