// Skills sources and their updates (skills and packs, owner decisions 2026-11-14). fushid keeps a bare
// mirror of each source in the persona config's `skills.sources` and writes the snapshot of every commit
// the lock pins (./sources.ts). A daily check fetches each source; when it moved past its pin, the owner
// gets one DM card: which skills and scripts changed, which typed tools those scripts back, risk flags, the
// diff stat, [Pin] [Not now]. Pin writes the new snapshot, dry-validates the typed tools that use the
// source (the manifest loads, every `{source:}` path resolves), then updates the lock, which every reader
// picks up live. `/fushi skills pin <source> <commit>` pins any commit the mirror has (a rollback: old
// snapshots are kept). Nothing is applied without the owner. A head whose changes touch none of the source's
// watched paths (./watch.ts) gets no card: the check records it as skipped quietly, `/fushi skills` shows it,
// and `/fushi skills check` offers it anyway.
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import type { AuditLog } from "../audit/index.ts";
import type { PersonaConfig } from "../config/schema.ts";
import {
  type Db,
  decideOffer,
  getOffer,
  insertOffer,
  lastCheck,
  type OfferSummary,
  offerFor,
  offers,
  recordCheck,
  recordSkipped,
  type SkillOffer,
  setOfferCard,
} from "../registry/index.ts";
import type { SourceGit } from "./git.ts";
import type { ScriptRef } from "./load.ts";
import { type LockSource, parseSkillEntry, writePin } from "./lock.ts";
import {
  findSkills,
  materialise,
  mirrorDir,
  readSnapshot,
  type SnapshotInfo,
  snapshotsOf,
  sourceSnapshotDir,
} from "./sources.ts";
import { cutAt } from "./visible.ts";
import { touched, type WatchSet, watchLine, watchSet } from "./watch.ts";

export const SKILLS_CHOICES = ["pin", "not_now"] as const;
const BUTTONS: CardButton[] = [
  { label: "Pin", choice: "pin", style: "primary" },
  { label: "Not now", choice: "not_now" },
];
/** Files that are docs, not code: a change to one is not a script change. */
const DOC_FILE = /\.(?:md|markdown|txt|rst|png|jpe?g|gif|svg|webp)$/i;
const short = (c: string | undefined) => (c ? c.slice(0, 12) : "none");

export interface SkillSourcesOptions {
  db: Db;
  audit: Pick<AuditLog, "write">;
  git: SourceGit;
  sourcesDir: string;
  lockFile: string;
  lock: LockSource;
  /** The persona config's `skills` (read live). */
  config: () => PersonaConfig["skills"];
  /** The loaded typed tools' scripts in source snapshots (the update card names the tools a script backs). */
  scripts: () => readonly ScriptRef[];
  /**
   * The dry validation before a pin: the packs loaded with `sourceId` resolving to `snap`; the problems of
   * the tools that use the source (a refused pack, a tool gone, a path that doesn't resolve). Empty: fine.
   */
  validate: (sourceId: string, snap: SnapshotInfo) => string[];
  owner: Pick<OwnerDm, "sendCard" | "send">;
  out?: Pick<ChatOut, "edit">;
  ownerId: () => string;
  /** The lock changed (a pin): packs and sessions pick it up. */
  changed?: () => void;
  now?: () => Date;
  newId?: () => string;
  log?: (message: string) => void;
}

/** A source's location: a local path (`~/` expanded) or a URL as written. */
function locationOf(git: string): string {
  return git.startsWith("~/") ? join(homedir(), git.slice(2)) : git;
}

export class SkillSources {
  readonly #o: SkillSourcesOptions;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(o: SkillSourcesOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  /** One at a time: checks, pins and materialising never overlap. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }

  #mirror(id: string): string {
    return mirrorDir(this.#o.sourcesDir, id);
  }

  /** The snapshot of `id` at `commit`, written from the mirror when missing (fetching once if needed). */
  async snapshot(id: string, commit: string): Promise<SnapshotInfo> {
    const dir = sourceSnapshotDir(this.#o.sourcesDir, id, commit);
    const have = readSnapshot(dir);
    if (have) return have;
    const src = this.#o.config().sources[id];
    let found = await this.#o.git.resolve(this.#mirror(id), commit);
    if (!found && src) {
      await this.#o.git.fetch(this.#mirror(id), locationOf(src.git), src.ref);
      found = await this.#o.git.resolve(this.#mirror(id), commit);
    }
    if (found !== commit)
      throw new Error(
        `commit ${short(commit)} isn't in ${id}'s mirror (${src ? `branch ${src.ref}` : "no such source"})`,
      );
    const info = await materialise({
      git: this.#o.git,
      gitDir: this.#mirror(id),
      dir,
      id,
      plugin: id,
      commit,
    });
    this.#o.audit.write({
      actor: "fushid",
      kind: "skills.snapshot",
      decision: "written",
      refs: {
        source: id,
        commit,
        files: info.files,
        skills: Object.keys(info.skills).length,
        hash: info.hash,
      },
    });
    return info;
  }

  /** Every pin of the lock in force has its snapshot; the problems, for the owner. */
  ensurePinned(): Promise<string[]> {
    return this.#serial(async () => {
      const problems: string[] = [];
      for (const [id, commit] of this.#o.lock.current().pins) {
        try {
          await this.snapshot(id, commit);
        } catch (err) {
          problems.push(`${id}@${short(commit)}: ${(err as Error).message.slice(0, 200)}`);
        }
      }
      return problems;
    });
  }

  /** Checks every source whose last check is older than `checkEveryHours` (the hourly tick). */
  async tick(): Promise<void> {
    const cfg = this.#o.config();
    const due = Object.keys(cfg.sources).filter((id) => {
      const last = lastCheck(this.#o.db, id);
      return !last || this.#now().getTime() - Date.parse(last.checkedAt) >= cfg.checkEveryHours * 3600_000;
    });
    for (const id of due)
      await this.check(id).catch((err: unknown) => this.#log(`check ${id}: ${(err as Error).message}`));
  }

  /**
   * Fetches one source; offers its head when it moved past the pin and its changes touch the source's
   * watched paths (./watch.ts), else records it as skipped quietly. `force` (the owner's `/fushi skills
   * check`): offered whatever it touches. The line for the owner.
   */
  check(id: string, o: { force?: boolean } = {}): Promise<string> {
    return this.#serial(async () => {
      const src = this.#o.config().sources[id];
      if (!src) return `${id}: not a source in the persona config.`;
      const at = this.#now();
      let head: string;
      try {
        head = await this.#o.git.fetch(this.#mirror(id), locationOf(src.git), src.ref);
      } catch (err) {
        const why = cutAt(err instanceof Error ? err.message : String(err), 300);
        recordCheck(this.#o.db, id, at, undefined, why);
        this.#o.audit.write({
          actor: "fushid",
          kind: "skills.check",
          decision: "failed",
          reason: why,
          refs: { source: id },
        });
        return `${id}: the fetch failed (${why}).`;
      }
      recordCheck(this.#o.db, id, at, head);
      try {
        return await this.#afterFetch(id, head, at, o);
      } catch (err) {
        // Anything past the fetch (the fetched commit's tree, its diff, a card) is a failed check too:
        // git's words can quote what the fetched commit holds, so the line reads like a failed fetch's,
        // which marks a session that reads it (src/core/sessions/manager-skills.ts `CHECK_FAILED`).
        const why = cutAt(err instanceof Error ? err.message : String(err), 300);
        recordCheck(this.#o.db, id, at, head, why);
        this.#o.audit.write({
          actor: "fushid",
          kind: "skills.check",
          decision: "failed",
          reason: why,
          refs: { source: id, head },
        });
        return `${id}: the check failed after the fetch (${why}).`;
      }
    });
  }

  /** `check` once the fetch gave `head`: up to date, offered already, skipped, or a new card. */
  async #afterFetch(id: string, head: string, at: Date, o: { force?: boolean }): Promise<string> {
    const pin = this.#o.lock.current().pins.get(id);
    if (pin === head) {
      recordSkipped(this.#o.db, id, undefined);
      this.#checked(id, head, pin, "up_to_date");
      return `${id}: up to date (${short(head)}).`;
    }
    const known = offerFor(this.#o.db, id, head);
    if (known && known.state !== "pending") {
      this.#checked(id, head, pin, "offered_already");
      return `${id}: ${short(head)} was offered already (${known.state}).`;
    }
    const diff = await this.#diff(id, pin, head);
    const hits = pin ? touched(diff.watch, diff.files) : [];
    const quiet = pin !== undefined && hits.length === 0 && o.force !== true;
    if (known) {
      // A card waiting for this head, sent before the paths rule or before the lock changed: judged again.
      // One the owner asked for stays.
      if (!quiet || known.summary.forced === true) {
        this.#checked(id, head, pin, "offered_already");
        return `${id}: ${short(head)} was offered already (pending).`;
      }
      decideOffer(this.#o.db, known.offerId, "superseded", "fushid", at, "touches none of the watched paths");
      await this.#resolveCard(
        known,
        `Skipped: none of its changes touch what you use from ${id} (${watchLine(diff.watch, 4)}). \`/fushi skills check ${id}\` offers it again.`,
      );
    }
    if (quiet && pin) return this.#skip(id, pin, head, diff, at);
    recordSkipped(this.#o.db, id, undefined);
    const summary = await this.#summary(id, pin, head, diff);
    if (hits.length > 0) summary.touches = hits.map((h) => `${h.path} (${h.why})`);
    else if (pin) summary.forced = true;
    for (const old of offers(this.#o.db, { state: "pending", sourceId: id })) {
      decideOffer(this.#o.db, old.offerId, "superseded", "fushid", at, `superseded by ${short(head)}`);
      await this.#resolveCard(old, `Superseded: ${id} moved on to ${short(head)} (a new card).`);
    }
    const offer = insertOffer(this.#o.db, {
      offerId: this.#o.newId?.() ?? `so_${randomBytes(8).toString("hex")}`,
      sourceId: id,
      ...(pin ? { fromCommit: pin } : {}),
      toCommit: head,
      summary,
      at,
    });
    this.#checked(id, head, pin, "offered");
    await this.#sendCard(offer);
    return `${id}: ${short(head)} offered (${pin ? `pinned at ${short(pin)}` : "not pinned yet"})${summary.forced ? ": none of its changes touch what you use, offered because you asked" : ""}.`;
  }

  #checked(id: string, head: string, pin: string | undefined, outcome: string): void {
    this.#o.audit.write({
      actor: "fushid",
      kind: "skills.check",
      decision: "checked",
      refs: { source: id, head, pin: pin ?? null, outcome },
    });
  }

  /** A head whose changes touch none of the watched paths: recorded, no card; older waiting cards go. */
  async #skip(id: string, pin: string, head: string, diff: Diff, at: Date): Promise<string> {
    let commits: number | undefined;
    try {
      commits = await this.#o.git.count?.(this.#mirror(id), pin, head);
    } catch {}
    recordSkipped(this.#o.db, id, {
      from: pin,
      to: head,
      ...(commits !== undefined ? { commits } : {}),
      files: diff.files.length,
      at: at.toISOString(),
    });
    for (const old of offers(this.#o.db, { state: "pending", sourceId: id })) {
      if (old.summary.forced === true) continue;
      decideOffer(
        this.#o.db,
        old.offerId,
        "superseded",
        "fushid",
        at,
        `superseded by ${short(head)} (skipped)`,
      );
      await this.#resolveCard(
        old,
        `Superseded: ${id} moved on to ${short(head)}, whose changes touch none of what you use (no card).`,
      );
    }
    this.#o.audit.write({
      actor: "fushid",
      kind: "skills.check",
      decision: "skipped",
      refs: {
        source: id,
        head,
        pin,
        commits: commits ?? null,
        files: diff.files.length,
        watched: diff.watch.paths.map((w) => w.path).slice(0, 50),
        explicit: diff.watch.explicit,
      },
    });
    const n = commits === undefined ? "its changes" : `its ${commits} commit${commits === 1 ? "" : "s"}`;
    return `${id}: ${short(head)} skipped quietly: ${n} touch none of what you use (pinned at ${short(pin)}). \`/fushi skills check ${id}\` offers it anyway.`;
  }

  /** The files changed from the pin to the head, the skills at each, and the watched paths. */
  async #diff(id: string, pin: string | undefined, head: string): Promise<Diff> {
    const gitDir = this.#mirror(id);
    const headTree = (await this.#o.git.lsTree(gitDir, head)).map((e) => e.path);
    const headSkills = findSkills(headTree).skills;
    const pinSnap = pin ? readSnapshot(sourceSnapshotDir(this.#o.sourcesDir, id, pin)) : undefined;
    const pinTree = pin && !pinSnap ? (await this.#o.git.lsTree(gitDir, pin)).map((e) => e.path) : [];
    const pinSkills = pin ? (pinSnap?.skills ?? findSkills(pinTree).skills) : {};
    const files = pin ? (await this.#o.git.changed(gitDir, pin, head)).map((c) => c.path) : [];
    const lock = this.#o.lock.current();
    const enabled = Object.entries(lock.skills).flatMap(([, l]) =>
      l.map(parseSkillEntry).flatMap((r) => (r.source === id ? [r.name] : [])),
    );
    const top = (p: string) => (p.includes("/") ? [p.split("/")[0] as string] : []);
    const configured = this.#o.config().sources[id]?.paths;
    const watch = watchSet({
      ...(configured ? { configured } : {}),
      enabled,
      pinSkills,
      headSkills,
      scripts: this.#o.scripts().filter((s) => s.source === id),
      tops: [...new Set([...headTree.flatMap(top), ...pinTree.flatMap(top), ...topsOf(pinSnap?.tree)])],
      ...(pinSnap ? { tree: pinSnap.tree } : {}),
    });
    return { files, headSkills, pinSkills, watch };
  }

  /** What changed between the pin and the head: skills, scripts, the tools they back, risk flags. */
  async #summary(id: string, pin: string | undefined, head: string, diff: Diff): Promise<OfferSummary> {
    const gitDir = this.#mirror(id);
    const { headSkills, pinSkills } = diff;
    const paths = new Set(diff.files);
    const inside = (folder: string) => [...paths].some((p) => p === folder || p.startsWith(`${folder}/`));
    const skills = pin
      ? [...new Set([...Object.keys(headSkills), ...Object.keys(pinSkills)])]
          .filter((n) => {
            const a = headSkills[n];
            const b = pinSkills[n];
            return (a !== undefined && inside(a)) || (b !== undefined && inside(b)) || a !== b;
          })
          .sort()
      : Object.keys(headSkills).sort();
    const added = Object.keys(headSkills)
      .filter((n) => !(n in pinSkills))
      .sort();
    const removed = pin
      ? Object.keys(pinSkills)
          .filter((n) => !(n in headSkills))
          .sort()
      : [];
    const scripts = [...paths].filter((p) => !DOC_FILE.test(p)).sort();
    const refs = this.#o.scripts().filter((s) => s.source === id);
    const tools = [...new Set(refs.filter((s) => paths.has(s.path)).map((s) => s.tool))].sort();
    const lock = this.#o.lock.current();
    const used = (kind: (k: string) => boolean) =>
      Object.entries(lock.skills)
        .filter(([k]) => kind(k))
        .flatMap(([, l]) => l.map(parseSkillEntry))
        .filter((r) => r.source === id && skills.includes(r.name))
        .map((r) => r.name);
    const flags: string[] = [];
    const ownerUsed = used((k) => k === "owner");
    if (ownerUsed.length > 0) flags.push(`owner-session skills changed: ${ownerUsed.join(", ")}`);
    if (tools.length > 0) flags.push(`typed-tool scripts changed: ${tools.join(", ")}`);
    const shared = scripts.filter(
      (p) => !Object.values({ ...headSkills, ...pinSkills }).some((f) => p.startsWith(`${f}/`)),
    );
    if (shared.length > 0) flags.push(`shared code outside skill folders changed (${shared.length} files)`);
    const codingUsed = used((k) => k.startsWith("coding/"));
    if (codingUsed.length > 0) flags.push(`coding-session skills changed: ${codingUsed.join(", ")}`);
    const stat = pin ? await this.#o.git.shortstat(gitDir, pin, head) : "first pin";
    return { skills, added, removed, scripts, tools, flags, stat };
  }

  #card(o: SkillOffer, token: ReturnType<typeof issueCardToken>): OutboundMessage & { form: "approval" } {
    const s = o.summary;
    const list = (xs: readonly string[], n = 12) =>
      xs.length === 0
        ? "none"
        : `${xs.slice(0, n).join(", ")}${xs.length > n ? ` (+${xs.length - n} more)` : ""}`;
    const reasons = [
      `Skills changed: ${list(s.skills)}${s.added.length > 0 ? ` · new: ${list(s.added, 6)}` : ""}${s.removed.length > 0 ? ` · removed: ${list(s.removed, 6)}` : ""}`,
      `Scripts changed: ${list(s.scripts, 8)}`,
      `Typed tools those scripts back: ${list(s.tools)}`,
      ...(s.touches && s.touches.length > 0
        ? [`Touches what you use: ${list(s.touches, 6)}`]
        : s.forced
          ? ["Touches none of what you use: offered because you asked (`/fushi skills check`)"]
          : []),
      `Risk: ${s.flags.length > 0 ? s.flags.join(" · ") : "docs only"}`,
      `Diff: ${s.stat} · git --git-dir ${this.#mirror(o.sourceId)} diff ${short(o.fromCommit)} ${short(o.toCommit)}`,
      "Pin: the new snapshot is written, the tools that use it are checked, then every new session uses it. Rollback: /fushi skills pin <source> <commit>.",
    ];
    return {
      form: "approval",
      title: `Skills update: ${o.sourceId}`,
      summary: o.fromCommit
        ? `\`${o.sourceId}\` moved from ${short(o.fromCommit)} to ${short(o.toCommit)}. Nothing changes until you pin it.`
        : `\`${o.sourceId}\` isn't pinned yet; its head is ${short(o.toCommit)}.`,
      action: `pin ${o.sourceId} ${o.toCommit}`,
      reasons,
      token,
      buttons: BUTTONS,
    };
  }

  async #sendCard(o: SkillOffer): Promise<void> {
    const box: { token?: ReturnType<typeof issueCardToken> } = {};
    const r = await this.#o.owner.sendCard((chatId) => {
      box.token = issueCardToken(this.#o.db, {
        purpose: "skills",
        refId: o.offerId,
        chatId,
        choices: SKILLS_CHOICES,
        ttlMs: 14 * 24 * 3600_000,
        now: this.#now(),
      });
      return this.#card(o, box.token);
    });
    if (!r.ok || !box.token) {
      this.#log(`card for ${o.offerId} not sent: ${r.ok ? "no token" : r.reason}`);
      return;
    }
    bindCardToken(this.#o.db, box.token, r.sent.messageId);
    setOfferCard(this.#o.db, o.offerId, r.sent.chatId, r.sent.messageId);
    this.#o.audit.write({
      actor: "fushid",
      kind: "skills.offer",
      decision: "card_sent",
      refs: {
        offerId: o.offerId,
        source: o.sourceId,
        from: o.fromCommit ?? null,
        to: o.toCommit,
        flags: o.summary.flags,
      },
    });
  }

  async #resolveCard(
    o: SkillOffer,
    resolved: string,
    outcome: "approved" | "denied" | "cancelled" = "cancelled",
  ): Promise<void> {
    const out = this.#o.out;
    const cur = getOffer(this.#o.db, o.offerId) ?? o;
    if (!out || cur.chatId === undefined || cur.messageId === undefined) return;
    const token = issueCardToken(this.#o.db, {
      purpose: "skills",
      refId: o.offerId,
      chatId: cur.chatId,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    try {
      await out.edit(
        cur.chatId,
        cur.messageId,
        { ...this.#card(cur, token), buttons: [], resolved, outcome },
        { dmWith: this.#o.ownerId() },
      );
    } catch (err) {
      this.#log(`card ${cur.messageId} not resolved: ${(err as Error).message}`);
    }
  }

  /** The owner's click on an update card (the intake checked the owner and the token). */
  click(i: { offerId: string; choice: string; by: string }): Promise<void> {
    return (async () => {
      const o = getOffer(this.#o.db, i.offerId);
      if (o?.state !== "pending") return;
      if (i.choice === "not_now") {
        decideOffer(this.#o.db, o.offerId, "declined", i.by, this.#now());
        this.#o.audit.write({
          actor: i.by,
          kind: "skills.offer",
          decision: "declined",
          refs: { offerId: o.offerId, source: o.sourceId, to: o.toCommit },
        });
        await this.#resolveCard(
          o,
          `Not now: ${o.sourceId} stays on ${short(o.fromCommit)}. A newer commit gets a new card.`,
          "denied",
        );
        return;
      }
      if (i.choice !== "pin") return;
      const line = await this.pin(o.sourceId, o.toCommit, i.by, o.offerId);
      await this.#resolveCard(
        o,
        line,
        getOffer(this.#o.db, o.offerId)?.state === "pinned" ? "approved" : "cancelled",
      );
    })();
  }

  /**
   * Pins `rev` (a full or short commit the mirror has) for `id`: snapshot, dry validation, lock. The line
   * for the owner. `offerId`: the card it answers.
   */
  pin(id: string, rev: string, by: string, offerId?: string): Promise<string> {
    return this.#serial(async () => {
      const at = this.#now();
      const fail = (why: string) => {
        if (offerId) decideOffer(this.#o.db, offerId, "failed", by, at, why);
        this.#o.audit.write({
          actor: by,
          kind: "skills.pin",
          decision: "refused",
          reason: why,
          refs: { source: id, rev },
        });
        return `Not pinned: ${why}. ${id} stays on ${short(this.#o.lock.current().pins.get(id))}.`;
      };
      if (!/^[0-9a-f]{7,40}$/.test(rev)) return fail(`${rev.slice(0, 60)} isn't a commit hash`);
      if (!this.#o.config().sources[id] && !this.#o.lock.current().pins.has(id))
        return fail(`${id} isn't a source in the persona config`);
      let commit = await this.#o.git.resolve(this.#mirror(id), rev);
      if (!commit) {
        const src = this.#o.config().sources[id];
        if (src) {
          try {
            await this.#o.git.fetch(this.#mirror(id), locationOf(src.git), src.ref);
          } catch {}
          commit = await this.#o.git.resolve(this.#mirror(id), rev);
        }
      }
      if (!commit) return fail(`no commit ${rev} in ${id}'s mirror`);
      let snap: SnapshotInfo;
      try {
        snap = await this.snapshot(id, commit);
      } catch (err) {
        return fail(`its snapshot couldn't be written (${(err as Error).message.slice(0, 200)})`);
      }
      const problems = this.#o.validate(id, snap);
      if (problems.length > 0)
        return fail(`the tools that use it don't load with it: ${problems.slice(0, 5).join("; ")}`);
      let before: string | undefined;
      try {
        const r = writePin(this.#o.lockFile, id, commit);
        before = r.before;
      } catch (err) {
        return fail(`the lock couldn't be written (${(err as Error).message.slice(0, 200)})`);
      }
      if (offerId) decideOffer(this.#o.db, offerId, "pinned", by, at);
      else
        for (const p of offers(this.#o.db, { state: "pending", sourceId: id }))
          if (p.toCommit === commit) decideOffer(this.#o.db, p.offerId, "pinned", by, at);
      this.#o.audit.write({
        actor: by,
        kind: "skills.pin",
        decision: "pinned",
        refs: {
          source: id,
          from: before ?? null,
          to: commit,
          hash: snap.hash,
          via: offerId ? "card" : "command",
        },
      });
      this.#o.lock.current();
      this.#o.changed?.();
      return `Pinned ${id} at ${short(commit)}${before ? ` (was ${short(before)})` : ""}: new sessions use it now.`;
    });
  }

  /**
   * `/fushi skills`: the sources, their pins and snapshots kept, and the updates waiting or skipped. A failed
   * check shows git's error unless `errors` is false (a session's view: git's words may quote the remote).
   */
  sourceLines(o: { errors?: boolean } = {}): string[] {
    const lock = this.#o.lock.current();
    const ids = [...new Set([...Object.keys(this.#o.config().sources), ...lock.pins.keys()])].sort();
    const lines: string[] = [];
    for (const id of ids) {
      const pin = lock.pins.get(id);
      const check = lastCheck(this.#o.db, id);
      const kept = snapshotsOf(this.#o.sourcesDir, id).length;
      const sk = check?.skipped;
      const skipped =
        sk && sk.to === check?.head && sk.from === pin
          ? ` (${sk.commits === undefined ? "" : `${sk.commits} commit${sk.commits === 1 ? "" : "s"}, `}none touching your skills; \`/fushi skills check ${id}\` offers it anyway)`
          : "";
      lines.push(
        `- ${id}: pinned ${short(pin)}${check?.head && check.head !== pin ? `, upstream at ${short(check.head)}${skipped}` : ""}` +
          `${check ? `, checked ${check.checkedAt.slice(0, 16).replace("T", " ")}` : ", never checked"}` +
          `${check?.error ? (o.errors === false ? " (failed)" : ` (failed: ${check.error.slice(0, 80)})`) : ""}, ${kept} snapshot${kept === 1 ? "" : "s"} kept`,
      );
    }
    return lines;
  }

  /** What a source's update check watches now (`/fushi skills available <source>`): one line. */
  async watching(id: string): Promise<string | undefined> {
    const pin = this.#o.lock.current().pins.get(id);
    if (!pin) return undefined;
    try {
      const d = await this.#diff(id, pin, pin);
      return `${d.watch.explicit ? "Cards for" : "Cards for (by default)"} ${id}: changes to ${watchLine(d.watch, 10)}.`;
    } catch {
      return undefined;
    }
  }

  /** Runs `fn` after every check, pin or lock write before it (the lock has one writer at a time). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.#serial(fn);
  }

  /** The source ids in the persona config. */
  configured(): string[] {
    return Object.keys(this.#o.config().sources).sort();
  }

  pending(): SkillOffer[] {
    return offers(this.#o.db, { state: "pending" });
  }

  #log(message: string): void {
    this.#o.log?.(`skills: ${message}`);
  }
}

interface Diff {
  /** The files changed from the pin to the head (none without a pin). */
  files: string[];
  headSkills: Record<string, string>;
  pinSkills: Record<string, string>;
  watch: WatchSet;
}

/** A snapshot tree's top-level folders. */
function topsOf(tree: string | undefined): string[] {
  if (!tree) return [];
  try {
    return readdirSync(tree, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** A skill's folder in a snapshot, for display (`plugins/oncall/skills/alert-rca`). */
export function skillFolder(info: SnapshotInfo, name: string): string | undefined {
  const f = info.skills[name];
  return f === undefined ? undefined : posix.normalize(f);
}
