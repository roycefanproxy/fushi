// Clones (walkthrough docs/m0/walkthroughs/repo-clones.md): FUSHI's own clone of each registered repo with
// a `remote`, a bare repo under `~/.fushi/repos/<id>`, and the only code that creates, fetches, gcs or deletes
// one. It
//   - makes the first clone in `.<id>.partial` (seeded once from the owner's checkout's copy of `origin`,
//     Q2), with its progress in one DM message and a stall watch, then renames it into place;
//   - fetches each clone on a schedule (`fetch.everyMinutes`, one repo at a time; every repo at start and at a
//     wake), gcs it weekly after a good fetch, and tells the owner when fetching fails and when it works again;
//   - answers the Gate (`ready`) before a typed tool reads a repo: a present commit reads at once, a missing
//     one waits up to 20 s on a fetch, a `fresh` tool's ref is fetched when older than it allows;
//   - fetches before every coding start (`beforeStart`) and pins each coding tree's base with a keep ref;
//   - keeps one writer at a time per clone (first clone, fetch, `fetch <sha>`, gc, keep refs, tree creation);
//     reads never queue;
//   - pauses fetching and cloning below the disk floor and while FUSHI is stopped;
//   - never deletes a clone on a file edit: a removed repo's clone goes on the owner's tap, after its last tree.
// Every git command goes through the shared spawn helper (Trees' runner): argv only, hooks, fsmonitor and
// `ext::` off, `--git-dir=<clone>`, the temp folder as cwd. No command names the owner's checkout except the
// seed's read of its `.git` (a property test holds it).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import type { CardButton, CardToken, OutboundMessage } from "../adapter/contract.ts";
import type { ChatOut, SendOutcome } from "../adapter/membership.ts";
import type { OwnerDm } from "../adapter/owner.ts";
import { checkOwnerTap, sendOwnerCard, sentCard } from "../adapter/owner-card.ts";
import type { AuditLog } from "../audit/index.ts";
import type { Paths } from "../config/load.ts";
import { isLocalRemote, type ResolvedRepo } from "../config/schema.ts";
import { SAFE } from "../process/git-safe.ts";
import {
  type ClonePatch,
  type CloneRow,
  type Db,
  deleteClone,
  getClone,
  HOLDING,
  insertClone,
  isStopped,
  listClones,
  updateClone,
  worktreesIn,
} from "../registry/index.ts";
import { KeyedSerial } from "../util/serial.ts";
import { type DiskGuard, GIB, gib } from "./disk.ts";
import { within } from "./repos.ts";
import type { GitExec, GitResult } from "./worktrees.ts";

/**
 * A fetch from a folder on this machine (an imported repo's `remote`, the seed from the owner's checkout) starts
 * `git upload-pack` in that folder, as fushid and outside any sandbox, and it reads that repo's config. So
 * every such fetch names its own upload-pack (git-fetch(1) `--upload-pack`) with the settings that could run
 * a program or widen what is served turned off on its command line, which wins over the repo's config:
 * hooks, fsmonitor, the alternates' refs command (`true` prints none) and object filters. (A pack-objects
 * hook is read only from protected config, never the repo's.) And `GIT_ALLOW_PROTOCOL=file` allows nothing
 * but the local transport for it. A network remote keeps its own transport (ssh, https) unchanged.
 */
export const LOCAL_UPLOAD_PACK: readonly string[] = [
  "--upload-pack=git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand=true -c uploadpack.allowFilter=false upload-pack",
];
export const LOCAL_ONLY: Readonly<Record<string, string>> = { GIT_ALLOW_PROTOCOL: "file" };

const uploadPackFor = (remote: string | undefined): readonly string[] =>
  isLocalRemote(remote) ? LOCAL_UPLOAD_PACK : [];
const envFor = (remote: string | undefined): { env?: Readonly<Record<string, string>> } =>
  isLocalRemote(remote) ? { env: LOCAL_ONLY } : {};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FULL = /^[0-9a-f]{40}$/;

/** The time bounds of §2.2 and the freshness rule's windows (§2.3); tests shorten them. */
export interface CloneBounds {
  /** A first clone, and the silence after which it counts as stalled. */
  firstCloneMs: number;
  stallMs: number;
  fetchMs: number;
  gcMs: number;
  /** How long a read waits on a fetch, and a coding start. */
  readWaitMs: number;
  startWaitMs: number;
  /** A fetch that ended this recently isn't run again for a miss (then `fetch origin <sha>` once). */
  recentMs: number;
  /** A coding start falls back to the last fetched state at most this old when the fetch fails. */
  startFallbackMs: number;
  gcEveryMs: number;
  /** The progress message is edited at most this often. */
  progressEveryMs: number;
  /** A failure keeps being reported at most this often. */
  reportEveryMs: number;
}

export const DEFAULT_BOUNDS: CloneBounds = {
  firstCloneMs: 60 * MIN,
  stallMs: 5 * MIN,
  fetchMs: 10 * MIN,
  gcMs: 30 * MIN,
  readWaitMs: 20_000,
  startWaitMs: 5 * MIN,
  recentMs: 2 * MIN,
  startFallbackMs: 4 * HOUR,
  gcEveryMs: 7 * DAY,
  progressEveryMs: MIN,
  reportEveryMs: DAY,
};

/**
 * The clone rows with a version that moves on every write: RepoSource reloads the registry when it moves
 * (a clone becoming ready changes a repo's read path and `allow` without an edit of repos.yaml, G9).
 */
export class CloneBook {
  readonly #db: Db;
  #version = 0;

  constructor(db: Db) {
    this.#db = db;
  }

  version(): number {
    return this.#version;
  }

  get(repoId: string): CloneRow | undefined {
    return getClone(this.#db, repoId);
  }

  list(): CloneRow[] {
    return listClones(this.#db);
  }

  insert(c: Parameters<typeof insertClone>[1]): CloneRow {
    this.#version++;
    return insertClone(this.#db, c);
  }

  update(repoId: string, patch: ClonePatch): CloneRow {
    this.#version++;
    return updateClone(this.#db, repoId, patch);
  }

  delete(repoId: string): void {
    this.#version++;
    deleteClone(this.#db, repoId);
  }
}

export type FetchTrigger = "schedule" | "read" | "coding" | "start" | "wake" | "owner";

export interface FetchOutcome {
  ok: boolean;
  reason?: string;
  /** Refs that moved, appeared or went. */
  moved: number;
  /** The default branch's tip before and after. */
  before?: string;
  after?: string;
}

/** What a typed tool's call needs from its repo's clone (§2.3). */
export interface GateNeed {
  /** The call's full commit hashes. */
  commits: readonly string[];
  /** The tool declares `fresh`: the last good fetch may be at most this old. */
  freshMs?: number;
}

export type GateResult = { ok: true; note?: string } | { ok: false; reason: string };

/** A coding start's base state: fetched now, or the last fetched state with its age and why the fetch failed. */
export type StartFetch =
  | { ok: true; fetchedNow: true }
  | { ok: true; fetchedNow: false; agoMs: number; error?: string }
  | { ok: false; reason: string };

/** One repo's line in `/fushi repos` and `repos.list`. */
export interface CloneListing {
  id: string;
  /** Registered in repos.yaml now. */
  registered: boolean;
  /** `ready`, `cloning`, …; `legacy` for an entry that reads the owner's checkout (no remote). */
  state: string;
  detail?: string;
  sizeBytes?: number;
  lastFetchOkAt?: string;
  lastFetchError?: string;
  defaultBranch?: string;
  tip?: string;
  trees: number;
  /** Why an `allow: code` entry loaded as `read` (RepoSource's refusal), filled by the caller. */
  readOnly?: string;
}

export interface ClonesOptions {
  db: Db;
  book: CloneBook;
  audit: Pick<AuditLog, "write">;
  git: GitExec;
  paths: Pick<Paths, "reposDir" | "worktreesDir">;
  /** The registry as loaded (RepoSource.current()). */
  repos: () => readonly ResolvedRepo[];
  /** `fetch.everyMinutes` from repos.yaml. */
  everyMinutes: () => number;
  /** Its own guard on the clones' and trees' volume, with the coding limits. */
  disk: DiskGuard;
  owner: Pick<OwnerDm, "send" | "sendCard">;
  out: Pick<ChatOut, "edit">;
  ownerId: () => string;
  now?: () => Date;
  bounds?: Partial<CloneBounds>;
  /** Waits (the Gate's 20 s): real timers by default. */
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

interface Running {
  repoId: string;
  controller: AbortController;
  /** Why it was stopped: the kill switch or the disk floor. */
  why?: "stopped" | "disk";
}

export class Clones {
  readonly #o: ClonesOptions;
  readonly #b: CloneBounds;
  readonly #now: () => Date;
  readonly #queues = new KeyedSerial();
  readonly #fetching = new Map<string, Promise<FetchOutcome>>();
  readonly #fetchControllers = new Map<string, AbortController>();
  /** `fetch origin <sha>` tried once per repo and hash. */
  readonly #shaTried = new Set<string>();
  /** Repos due a fetch at the next chance (start, wake, the kill switch off, the disk back), and why. */
  #allDue = true;
  #dueTrigger: FetchTrigger = "start";
  #cloning: Running | undefined;
  #firstClone: Promise<void> | undefined;
  #scheduled: Promise<unknown> | undefined;
  #lastTick: number | undefined;
  #wasStopped = false;
  /** A first clone's progress, the latest seen. */
  readonly #progress = new Map<string, string>();

  constructor(o: ClonesOptions) {
    this.#o = o;
    this.#b = { ...DEFAULT_BOUNDS, ...o.bounds };
    this.#now = o.now ?? (() => new Date());
  }

  /** Waits for the running first clone and scheduled fetch (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const pending = [
        this.#firstClone,
        this.#scheduled,
        ...this.#fetching.values(),
        ...this.#queues.tails(),
      ];
      if (pending.every((p) => p === undefined)) return;
      await Promise.allSettled(pending);
      if (this.#firstClone === undefined && this.#scheduled === undefined && this.#fetching.size === 0) {
        await Promise.allSettled(this.#queues.tails());
        return;
      }
    }
  }

  #audit(kind: string, decision: string, refs: Record<string, unknown>, reason?: string, actor = "fushid") {
    this.#o.audit.write({ actor, kind, decision, refs, ...(reason ? { reason: reason.slice(0, 300) } : {}) });
  }

  #log(m: string): void {
    this.#o.log?.(m);
  }

  /** One writer at a time per clone: the first clone, fetches, gc, keep refs, tree creation. */
  queue<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
    return this.#queues.run(repoId, fn);
  }

  #git(clone: string, args: readonly string[], timeoutMs: number, extra?: Partial<Parameters<GitExec>[1]>) {
    return this.#o.git([...SAFE, `--git-dir=${clone}`, ...args], { timeoutMs, ...extra });
  }

  #repo(id: string): ResolvedRepo | undefined {
    return this.#o.repos().find((r) => r.id === id);
  }

  /** Registered with a remote: the repos Clones serves. */
  #registered(): ResolvedRepo[] {
    return this.#o.repos().filter((r) => r.remote !== undefined && r.clone !== undefined);
  }

  #stopped(): boolean {
    return isStopped(this.#o.db);
  }

  #paused(): { paused: boolean; freeBytes: number | undefined } {
    const d = this.#o.disk.check([this.#o.paths.reposDir, this.#o.paths.worktreesDir]);
    if (d.changed && !d.paused) this.#allDue = true;
    return { paused: d.paused, freeBytes: d.freeBytes };
  }

  // ---- Start of fushid ----

  /**
   * At start (§1 i): a `.<id>.partial` folder is deleted and that clone starts over; a `ready` row whose
   * folder is gone is cloned again; keep refs no open tree holds are dropped; every repo is due a fetch.
   */
  async reconcile(): Promise<void> {
    const dir = this.#o.paths.reposDir;
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (/^\.[a-z0-9][a-z0-9._-]{0,63}\.partial$/.test(name))
          rmSync(join(dir, name), { recursive: true, force: true });
      }
    }
    for (const row of this.#o.book.list()) {
      if (row.state === "cloning") this.#o.book.update(row.repoId, { state: "waiting", waitReason: null });
      else if (
        (row.state === "ready" || row.state === "orphaned" || row.state === "removing") &&
        !isGitDir(row.path)
      ) {
        if (row.state === "ready") this.#o.book.update(row.repoId, { state: "waiting", waitReason: null });
        else this.#o.book.delete(row.repoId);
      }
    }
    const open = new Set(worktreesIn(this.#o.db, HOLDING).map((w) => w.worktreeId));
    for (const row of this.#o.book.list()) {
      if (row.state !== "ready" && row.state !== "orphaned" && row.state !== "removing") continue;
      const r = await this.#git(
        row.path,
        ["for-each-ref", "--format=%(refname)", "refs/fushi/keep/"],
        60_000,
      );
      for (const ref of r.stdout.split("\n").filter((l) => l !== "")) {
        const id = ref.slice("refs/fushi/keep/".length);
        if (!open.has(id))
          await this.queue(row.repoId, () => this.#git(row.path, ["update-ref", "-d", ref], 60_000));
      }
    }
    this.#allDue = true;
    this.#dueTrigger = "start";
    this.#lastTick = undefined;
    this.#sync();
  }

  // ---- The minute tick ----

  /** Each minute: the registry's repos get rows, removals happen, a waiting first clone or a due fetch starts. */
  async tick(): Promise<void> {
    const now = this.#now().getTime();
    if (this.#lastTick !== undefined && now - this.#lastTick > 3 * MIN) {
      this.#allDue = true;
      this.#dueTrigger = "wake";
    }
    this.#lastTick = now;
    this.#sync();
    if (this.#stopped()) {
      if (!this.#wasStopped) this.killSwitch(true);
      return;
    }
    if (this.#wasStopped) this.killSwitch(false);
    const disk = this.#paused();
    if (disk.paused) {
      if (this.#cloning) {
        this.#cloning.why = "disk";
        this.#cloning.controller.abort();
      }
      return;
    }
    this.#removals();
    if (this.#firstClone === undefined) this.#startFirstClone(disk.freeBytes);
    if (this.#firstClone === undefined && this.#scheduled === undefined) this.#startScheduledFetch();
  }

  /** The kill switch: no fetch or clone starts while stopped; a running one is killed (a first clone starts over). */
  killSwitch(stopped: boolean): void {
    if (stopped) {
      this.#wasStopped = true;
      if (this.#cloning) {
        this.#cloning.why = "stopped";
        this.#cloning.controller.abort();
      }
      for (const c of this.#fetchControllers.values()) c.abort();
    } else if (this.#wasStopped) {
      this.#wasStopped = false;
      this.#allDue = true;
    }
  }

  /** Rows for the registered repos; a repo gone from the registry orphans its clone (a card, never a delete). */
  #sync(): void {
    const regs = this.#registered();
    const at = this.#now();
    for (const r of regs) {
      const row = this.#o.book.get(r.id);
      const remote = r.remote as string;
      if (!row) {
        const estimate = estimateOf(r);
        this.#o.book.insert({
          repoId: r.id,
          remote,
          path: (r.clone as { path: string }).path,
          at,
          ...(estimate !== undefined ? { estimateBytes: estimate } : {}),
        });
        this.#audit("clone.queued", "queued", { repoId: r.id });
        continue;
      }
      if (row.remote !== remote) {
        if (row.state === "waiting" || row.state === "failed") {
          this.#o.book.update(r.id, { remote, failCount: 0, lastFetchError: null, reportedAt: null });
        } else if (row.state === "ready") {
          this.#orphan(row, `its remote changed to ${remote}`);
        }
        continue;
      }
      if (row.state === "orphaned" || row.state === "removing") {
        // Registered again with the same remote: the clone is reused.
        this.#o.book.update(r.id, isGitDir(row.path) ? { state: "ready" } : { state: "waiting" });
        this.#audit("clone.reused", "ready", { repoId: r.id });
      }
    }
    for (const row of this.#o.book.list()) {
      const reg = regs.find((r) => r.id === row.repoId);
      if (reg && reg.remote === row.remote) continue;
      if (reg) continue; // a remote change, handled above
      if (row.state === "ready") this.#orphan(row, "it isn't in repos.yaml any more");
      else if (row.state === "waiting" || row.state === "failed") this.#o.book.delete(row.repoId);
      else if (row.state === "cloning" && this.#cloning?.repoId === row.repoId) {
        this.#cloning.controller.abort();
      }
    }
  }

  // ---- First clone ----

  #startFirstClone(freeBytes: number | undefined): void {
    const every = this.#o.everyMinutes() * MIN;
    const now = this.#now().getTime();
    for (const r of this.#registered()) {
      const row = this.#o.book.get(r.id);
      if (!row || row.remote !== r.remote) continue;
      if (row.state === "failed") {
        // Retried at each scheduled tick (hourly by default).
        if (row.lastFetchAt && now - Date.parse(row.lastFetchAt) < every) continue;
      } else if (row.state !== "waiting") continue;
      const need = this.#o.disk.limitsGiB().resume * GIB + (row.estimateBytes ?? 0);
      if (freeBytes !== undefined && freeBytes < need) {
        if (row.waitReason !== "disk") {
          this.#o.book.update(r.id, { waitReason: "disk" });
          void this.#say(
            `Not cloning ${r.id} yet: ${gib(freeBytes)} free, and a clone starts only at ${this.#o.disk.limitsGiB().resume} GiB plus its size. It starts by itself.`,
          );
        }
        continue;
      }
      const p = this.queue(r.id, () => this.#clone(r)).finally(() => {
        this.#firstClone = undefined;
      });
      this.#firstClone = p.then(() => undefined);
      return;
    }
  }

  /** `.<id>.partial`: init, config, the seed, the fetch with progress, then one rename into place. */
  async #clone(repo: ResolvedRepo): Promise<void> {
    const id = repo.id;
    const path = (repo.clone as { path: string }).path;
    const partial = join(this.#o.paths.reposDir, `.${id}.partial`);
    const started = this.#now().getTime();
    const controller = new AbortController();
    const running: Running = { repoId: id, controller };
    this.#cloning = running;
    this.#o.book.update(id, { state: "cloning", waitReason: null });
    this.#audit("clone.started", "cloning", { repoId: id });
    const progress = new ProgressMessage(this, id, this.#b.progressEveryMs, this.#now);
    try {
      mkdirSync(this.#o.paths.reposDir, { recursive: true, mode: 0o700 });
      rmSync(partial, { recursive: true, force: true });
      if (existsSync(path)) throw new CloneFailure(`${path} is already there and isn't FUSHI's clone of it`);
      const init = await this.#o.git([...SAFE, "init", "--bare", "--quiet", partial], { timeoutMs: 60_000 });
      if (init.code !== 0) throw new CloneFailure(lastLine(init.stderr));
      await this.#configure(partial, repo);
      const deadline = started + this.#b.firstCloneMs;
      const seed = repo.ownerGitDir && isGitDir(repo.ownerGitDir) ? repo.ownerGitDir : undefined;
      if (seed) {
        await progress.say(
          `Cloning ${id} from your checkout's copy of origin (${repo.ownerGitDir ? sizeText(estimateOf(repo)) : "?"}, local), then from ${hostOf(repo.remote as string)}.`,
        );
        const s = await this.#withStall(controller, deadline, (onStderr, signal) =>
          this.#git(
            partial,
            [
              "fetch",
              ...LOCAL_UPLOAD_PACK,
              "--progress",
              "--no-tags",
              "--no-write-fetch-head",
              "--",
              seed,
              ...seedSpecs(repo),
            ],
            deadline - this.#now().getTime(),
            { signal, onStderr, env: LOCAL_ONLY },
          ),
        );
        if (s.code !== 0 && !controller.signal.aborted)
          this.#log(`clones: seed of ${id} from the checkout failed: ${lastLine(s.stderr)}`);
      }
      const f = await this.#withStall(controller, deadline, (onStderr, signal) =>
        this.#git(
          partial,
          [
            "fetch",
            ...uploadPackFor(repo.remote),
            "--progress",
            "--prune",
            "--no-tags",
            "--no-recurse-submodules",
            "--",
            "origin",
            ...fetchSpecs(repo),
          ],
          Math.max(1000, deadline - this.#now().getTime()),
          {
            ...envFor(repo.remote),
            signal,
            onStderr: (t) => {
              onStderr(t);
              const p = parseProgress(t);
              if (p) {
                this.#progress.set(id, p.percent);
                this.#o.book.update(id, { waitReason: p.percent });
                void progress.say(`Cloning ${id}: ${p.text}.`, true);
              }
            },
          },
        ),
      );
      if (running.why) throw new CloneStopped(running.why);
      if (f.stalled) throw new CloneFailure("stalled");
      if (f.timedOut) throw new CloneFailure("timed out");
      if (controller.signal.aborted) throw new CloneFailure("removed from repos.yaml");
      if (f.code !== 0) throw new CloneFailure(lastLine(f.stderr));
      const tip = await this.#git(
        partial,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${repo.defaultBranch}^{commit}`],
        60_000,
      );
      if (tip.code !== 0)
        throw new CloneFailure(`its default branch ${repo.defaultBranch} isn't on the remote`);
      await this.#git(partial, ["commit-graph", "write", "--reachable"], this.#b.gcMs);
      // FUSHI's clone borrows no other repo's objects (a fetch never writes alternates; this keeps it so).
      if (existsSync(join(partial, "objects", "info", "alternates")))
        throw new CloneFailure("the clone has objects/info/alternates: it must hold its own objects");
      renameSync(partial, path);
      const bytes = dirBytes(path);
      const at = this.#now().toISOString();
      this.#o.book.update(id, {
        state: "ready",
        waitReason: null,
        sizeBytes: bytes,
        lastFetchAt: at,
        lastFetchOkAt: at,
        lastFetchError: null,
        failCount: 0,
        reportedAt: null,
        lastGcAt: at,
        ...(repo.legacyGitDir ? { formerGitDir: repo.legacyGitDir } : {}),
      });
      const ms = this.#now().getTime() - started;
      this.#audit("clone.ready", "ready", { repoId: id, ms, bytes });
      await progress.say(
        `${id} cloned: ${sizeText(bytes)} in ${duration(ms)}. Code reads use it; it's fetched every ${everyText(this.#o.everyMinutes())}.`,
        false,
        true,
      );
      if (repo.legacyGitDir) await this.#moved(repo);
    } catch (err) {
      rmSync(partial, { recursive: true, force: true });
      if (err instanceof CloneStopped) {
        this.#o.book.update(id, { state: "waiting", waitReason: err.why });
        this.#audit("clone.failed", "stopped", { repoId: id }, err.why);
        await progress.say(
          err.why === "stopped"
            ? `Cloning ${id}: stopped with FUSHI. It starts over when FUSHI starts.`
            : `Cloning ${id}: stopped, the disk is low. It starts over when there's room.`,
          false,
          true,
        );
        return;
      }
      if (!this.#o.book.get(id)) return; // removed from repos.yaml while cloning
      const reason = (err as Error).message.slice(0, 300);
      const before = this.#o.book.get(id);
      const at = this.#now();
      const row = this.#o.book.update(id, {
        state: "failed",
        waitReason: null,
        lastFetchAt: at.toISOString(),
        lastFetchError: reason,
        failCount: (before?.failCount ?? 0) + 1,
      });
      this.#audit("clone.failed", "failed", { repoId: id }, reason);
      if (!row.reportedAt || at.getTime() - Date.parse(row.reportedAt) >= this.#b.reportEveryMs) {
        this.#o.book.update(id, { reportedAt: at.toISOString() });
        await this.#say(
          `Couldn't clone ${id}: ${reason}.${hint(reason, repo.remote as string)} Retry now with \`fushi repos fetch ${id}\`.`,
        );
      }
    } finally {
      this.#progress.delete(id);
      if (this.#cloning === running) this.#cloning = undefined;
    }
  }

  /** Runs a transfer with the stall watch: no stderr for `stallMs` kills it. */
  async #withStall(
    controller: AbortController,
    deadline: number,
    run: (onStderr: (t: string) => void, signal: AbortSignal) => Promise<GitResult>,
  ): Promise<GitResult & { stalled?: boolean }> {
    // Already aborted (the kill switch or a removal during an earlier step): an abort listener added now would
    // never fire, so the transfer would run in full. Start none.
    if (controller.signal.aborted) return { code: null, stdout: "", stderr: "", aborted: true };
    const inner = new AbortController();
    const onOuter = () => inner.abort();
    controller.signal.addEventListener("abort", onOuter, { once: true });
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        inner.abort();
      }, this.#b.stallMs);
      timer.unref?.();
    };
    arm();
    try {
      if (this.#now().getTime() >= deadline) return { code: null, stdout: "", stderr: "", timedOut: true };
      const r = await run(() => arm(), inner.signal);
      return stalled ? { ...r, stalled: true } : r;
    } finally {
      if (timer) clearTimeout(timer);
      controller.signal.removeEventListener("abort", onOuter);
    }
  }

  /** The clone's config, written by fushid at init (§2.2), never by a session. */
  async #configure(gitDir: string, repo: ResolvedRepo): Promise<void> {
    const set: Array<[string, string]> = [
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["protocol.ext.allow", "never"],
      ["remote.origin.url", repo.remote as string],
      ["remote.origin.tagOpt", "--no-tags"],
      ["fetch.prune", "true"],
      ["fetch.recurseSubmodules", "false"],
      ["gc.auto", "0"],
      ["gc.pruneExpire", "2.weeks.ago"],
    ];
    for (const [k, v] of set) {
      const r = await this.#git(gitDir, ["config", k, v], 60_000);
      if (r.code !== 0) throw new CloneFailure(`config ${k}: ${lastLine(r.stderr)}`);
    }
    for (const spec of fetchSpecs(repo)) {
      const r = await this.#git(gitDir, ["config", "--add", "remote.origin.fetch", spec], 60_000);
      if (r.code !== 0) throw new CloneFailure(`config remote.origin.fetch: ${lastLine(r.stderr)}`);
    }
  }

  /** Journey h 4, 5: the move's lines, and what earlier coding sessions left in the owner's checkout. */
  async #moved(repo: ResolvedRepo): Promise<void> {
    await this.#say(
      `${repo.id} now reads FUSHI's own clone. Rename \`gitDir:\` to \`checkout:\` in repos.yaml; FUSHI no longer reads your checkout.`,
    );
    const owner = repo.ownerGitDir;
    if (!owner) return;
    const held = new Set(
      worktreesIn(this.#o.db, HOLDING)
        .filter((w) => w.repoId === repo.id && w.layout === "checkout")
        .flatMap((w) => [w.branch, w.path]),
    );
    const branches = ownerBranches(owner, repo.branchPrefix).filter((b) => !held.has(b));
    const folders = ownerWorktrees(owner).filter((f) => !held.has(f));
    if (branches.length === 0 && folders.length === 0) return;
    const parts = [
      ...(branches.length > 0
        ? [`${branches.length} \`${repo.branchPrefix}…\` branch${branches.length === 1 ? "" : "es"}`]
        : []),
      ...(folders.length > 0 ? [`${folders.length} worktree folder${folders.length === 1 ? "" : "s"}`] : []),
    ];
    await this.#say(
      `Left in ${repo.checkout ?? owner} from earlier coding sessions: ${parts.join(", ")}. FUSHI no longer uses them: \`git branch -D …\`, \`git worktree remove …\` if you don't need them.`,
    );
  }

  // ---- Fetches ----

  #startScheduledFetch(): void {
    const every = this.#o.everyMinutes() * MIN;
    const now = this.#now().getTime();
    const due = this.#registered().filter((r) => {
      const row = this.#o.book.get(r.id);
      if (row?.state !== "ready" || row.remote !== r.remote) return false;
      return this.#allDue || !row.lastFetchAt || now - Date.parse(row.lastFetchAt) >= every;
    });
    const wasAll = this.#allDue;
    this.#allDue = false;
    if (due.length === 0) return;
    const trigger: FetchTrigger = wasAll ? this.#dueTrigger : "schedule";
    const run = async () => {
      for (const r of due) {
        if (this.#stopped() || this.#paused().paused) return;
        const row = this.#o.book.get(r.id);
        if (!wasAll && row?.lastFetchAt && this.#now().getTime() - Date.parse(row.lastFetchAt) < every)
          continue;
        await this.fetch(r.id, trigger);
      }
    };
    this.#scheduled = run().finally(() => {
      this.#scheduled = undefined;
    });
  }

  /** A fetch of the clone now, or the one running (joined). Never while stopped or below the disk floor. */
  fetch(repoId: string, trigger: FetchTrigger): Promise<FetchOutcome> {
    const running = this.#fetching.get(repoId);
    if (running) return running;
    const p = this.queue(repoId, () => this.#fetch(repoId, trigger)).finally(() => {
      if (this.#fetching.get(repoId) === p) this.#fetching.delete(repoId);
    });
    this.#fetching.set(repoId, p);
    return p;
  }

  async #fetch(repoId: string, trigger: FetchTrigger): Promise<FetchOutcome> {
    const repo = this.#repo(repoId);
    const row = this.#o.book.get(repoId);
    if (!repo || row?.state !== "ready") return { ok: false, reason: "the clone isn't ready", moved: 0 };
    if (this.#stopped()) return { ok: false, reason: "FUSHI is stopped", moved: 0 };
    const disk = this.#paused();
    if (disk.paused)
      return { ok: false, reason: `fetching is paused (${gib(disk.freeBytes)} free)`, moved: 0 };
    const started = this.#now().getTime();
    const before = await this.#refs(row.path);
    const controller = new AbortController();
    this.#fetchControllers.set(repoId, controller);
    let r: GitResult;
    try {
      r = await this.#git(
        row.path,
        [
          "fetch",
          ...uploadPackFor(repo.remote),
          "--quiet",
          "--prune",
          "--no-tags",
          "--no-recurse-submodules",
          "origin",
          ...fetchSpecs(repo),
        ],
        this.#b.fetchMs,
        { signal: controller.signal, ...envFor(repo.remote) },
      );
    } finally {
      this.#fetchControllers.delete(repoId);
    }
    const ms = this.#now().getTime() - started;
    if (r.aborted) {
      this.#audit("repo.fetch", "stopped", { repoId, trigger, ok: false, ms }, "stopped");
      return { ok: false, reason: "FUSHI is stopped", moved: 0 };
    }
    const at = this.#now();
    if (r.code !== 0) {
      const reason = r.timedOut ? "timed out" : lastLine(r.stderr);
      const failed = this.#o.book.update(repoId, {
        lastFetchAt: at.toISOString(),
        lastFetchError: reason,
        failCount: row.failCount + 1,
      });
      this.#audit("repo.fetch", "failed", { repoId, trigger, ok: false, ms }, reason);
      await this.#failing(repo, failed, at);
      return { ok: false, reason, moved: 0 };
    }
    const after = await this.#refs(row.path);
    const moved = movedRefs(before, after);
    const key = `refs/remotes/origin/${repo.defaultBranch}`;
    const was = this.#o.book.get(repoId);
    this.#o.book.update(repoId, {
      lastFetchAt: at.toISOString(),
      lastFetchOkAt: at.toISOString(),
      lastFetchError: null,
      failCount: 0,
      reportedAt: null,
    });
    this.#audit("repo.fetch", "ok", { repoId, trigger, ok: true, ms, refs: moved });
    if (was?.reportedAt && was.failCount >= 3) {
      const since = was.lastFetchOkAt ? Date.parse(was.lastFetchOkAt) : Date.parse(was.reportedAt);
      await this.#say(`${repoId}: fetching works again (it failed for ${duration(at.getTime() - since)}).`);
    }
    await this.#gc(repo);
    return {
      ok: true,
      moved,
      ...(before.get(key) ? { before: before.get(key) as string } : {}),
      ...(after.get(key) ? { after: after.get(key) as string } : {}),
    };
  }

  /** The third failure in a row, then at most daily (at once when the clone is over a day old). */
  async #failing(repo: ResolvedRepo, row: CloneRow, at: Date): Promise<void> {
    const old = !row.lastFetchOkAt || at.getTime() - Date.parse(row.lastFetchOkAt) > DAY;
    if (row.failCount < 3 && !old) return;
    if (row.reportedAt && at.getTime() - Date.parse(row.reportedAt) < this.#b.reportEveryMs) return;
    this.#o.book.update(repo.id, { reportedAt: at.toISOString() });
    const since = row.lastFetchOkAt ? clock(new Date(row.lastFetchOkAt), at) : "the first clone";
    await this.#say(
      `${repo.id}: fetching fails since ${since} (${row.lastFetchError ?? "?"}). Reads use the clone as of ${since}; coding starts say so. \`/fushi repos\` for every repo.`,
    );
  }

  /** After a good fetch, when the last gc is a week old: `git gc` (never below the disk floor). */
  async #gc(repo: ResolvedRepo): Promise<void> {
    const row = this.#o.book.get(repo.id);
    if (!row) return;
    const last = Date.parse(row.lastGcAt ?? row.createdAt);
    const now = this.#now();
    if (now.getTime() - last < this.#b.gcEveryMs || this.#paused().paused) return;
    const bytesBefore = dirBytes(row.path);
    const started = now.getTime();
    const r = await this.#git(row.path, ["gc", "--quiet"], this.#b.gcMs);
    const bytesAfter = dirBytes(row.path);
    this.#o.book.update(repo.id, { lastGcAt: this.#now().toISOString(), sizeBytes: bytesAfter });
    this.#audit(
      "repo.gc",
      r.code === 0 ? "ok" : "failed",
      { repoId: repo.id, ms: this.#now().getTime() - started, bytesBefore, bytesAfter },
      r.code === 0 ? undefined : lastLine(r.stderr),
    );
  }

  /** `git fetch origin <sha>`: a commit on a branch the clone doesn't follow. Once per repo and hash. */
  async fetchSha(repoId: string, sha: string): Promise<boolean> {
    const key = `${repoId} ${sha}`;
    const row = this.#o.book.get(repoId);
    if (this.#shaTried.has(key) || row?.state !== "ready" || !FULL.test(sha)) return false;
    const remote = this.#repo(repoId)?.remote ?? row.remote;
    if (this.#stopped() || this.#paused().paused) return false;
    this.#shaTried.add(key);
    return this.queue(repoId, async () => {
      const started = this.#now().getTime();
      const r = await this.#git(
        row.path,
        [
          "fetch",
          ...uploadPackFor(remote),
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "origin",
          sha,
        ],
        this.#b.fetchMs,
        envFor(remote),
      );
      this.#audit(
        "repo.fetch",
        r.code === 0 ? "ok" : "failed",
        {
          repoId,
          trigger: "read",
          ok: r.code === 0,
          ms: this.#now().getTime() - started,
          sha: sha.slice(0, 12),
        },
        r.code === 0 ? undefined : lastLine(r.stderr),
      );
      return r.code === 0;
    });
  }

  async #refs(gitDir: string): Promise<Map<string, string>> {
    const r = await this.#git(
      gitDir,
      ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"],
      60_000,
    );
    const out = new Map<string, string>();
    for (const line of r.stdout.split("\n")) {
      const sp = line.indexOf(" ");
      if (sp > 0) out.set(line.slice(sp + 1), line.slice(0, sp));
    }
    return out;
  }

  async #has(gitDir: string, sha: string): Promise<boolean> {
    const r = await this.#git(gitDir, ["cat-file", "-e", `${sha}^{commit}`], 30_000);
    return r.code === 0;
  }

  // ---- The Gate (§2.3) ----

  /**
   * Before a typed tool reads `repoId`: whether it may run now, and the note for the model. A present commit
   * is always fresh; a missing one waits on a fetch; a `fresh` tool's refs are fetched when older than it
   * allows. Never a fetch while stopped or below the disk floor.
   */
  async ready(repoId: string, need: GateNeed): Promise<GateResult> {
    const repo = this.#repo(repoId);
    if (!repo || repo.remote === undefined || repo.clone === undefined) return { ok: true }; // the runner decides
    const row = this.#o.book.get(repoId);
    if (row?.state !== "ready" || row.remote !== repo.remote) {
      if (repo.legacyGitDir) return { ok: true };
      return { ok: false, reason: notReady(repoId, row) };
    }
    const now = () => this.#now().getTime();
    const blocked = (): string | undefined => {
      if (this.#stopped()) return "FUSHI is stopped";
      const d = this.#paused();
      return d.paused ? `fetching is paused (${gib(d.freeBytes)} free)` : undefined;
    };
    const missing = async () => {
      const out: string[] = [];
      for (const c of need.commits) if (!(await this.#has(row.path, c))) out.push(c);
      return out;
    };
    let miss = await missing();
    if (miss.length === 0 && need.freshMs === undefined) return { ok: true };
    if (miss.length === 0 && need.freshMs !== undefined) {
      const last = this.#o.book.get(repoId)?.lastFetchOkAt;
      const age = last ? now() - Date.parse(last) : Number.POSITIVE_INFINITY;
      if (age <= need.freshMs) return { ok: true, note: `[as fetched ${ago(age)} ago]` };
      const why = blocked();
      const f = why ? { ok: false, reason: why } : await this.#waitFetch(repoId, "read", this.#b.readWaitMs);
      if (f.ok) return { ok: true, note: "[fetched just now]" };
      const at = last ? new Date(last) : undefined;
      return {
        ok: true,
        note: at
          ? `[as fetched ${ago(now() - at.getTime())} ago, ${clock(at, this.#now())}; fetching failed: ${f.reason}]`
          : `[fetching failed: ${f.reason}]`,
      };
    }
    const why = blocked();
    const short = miss[0]?.slice(0, 7) ?? "";
    const asOf = async () => {
      const r = this.#o.book.get(repoId);
      const tip = await this.#git(
        row.path,
        ["log", "-1", "--format=%H %cI", `refs/remotes/origin/${repo.defaultBranch}`],
        30_000,
      );
      const [hash, date] = tip.stdout.trim().split(" ");
      const last = r?.lastFetchOkAt ? new Date(r.lastFetchOkAt) : undefined;
      const age = last ? ` as of ${clock(last, this.#now())} (${ago(now() - last.getTime())} ago)` : "";
      const branch = hash
        ? `; ${repo.defaultBranch} there is ${hash.slice(0, 7)}${date ? ` (${clock(new Date(date), this.#now())})` : ""}. Code at ${hash.slice(0, 7)} or older can still be read`
        : "";
      return `The clone is${age}${branch}.`;
    };
    if (why)
      return { ok: false, reason: `Commit ${short} isn't in ${repoId}'s clone, and ${why}. ${await asOf()}` };
    const cur = this.#o.book.get(repoId);
    const last = cur?.lastFetchAt;
    if (
      last &&
      now() - Date.parse(last) < this.#b.recentMs &&
      last !== cur?.lastFetchOkAt &&
      !this.#fetching.has(repoId)
    )
      return {
        ok: false,
        reason: `Commit ${short} isn't in ${repoId}'s clone and the fetch failed (${cur?.lastFetchError ?? "?"}). ${await asOf()}`,
      };
    let fetchedNow = false;
    if (!last || now() - Date.parse(last) >= this.#b.recentMs || this.#fetching.has(repoId)) {
      const f = await this.#waitFetch(repoId, "read", this.#b.readWaitMs);
      if (!f.ok)
        return {
          ok: false,
          reason: `Commit ${short} isn't in ${repoId}'s clone and the fetch ${f.reason === "still running" ? "is still running" : `failed (${f.reason})`}. ${await asOf()}`,
        };
      fetchedNow = true;
      miss = await missing();
    }
    for (const sha of miss) if (await this.fetchSha(repoId, sha)) fetchedNow = true;
    miss = await missing();
    if (miss.length === 0)
      return { ok: true, ...(fetchedNow ? { note: `[${repoId} fetched just now]` } : {}) };
    const ended = this.#o.book.get(repoId)?.lastFetchAt;
    const t = ended ? clock(new Date(ended), this.#now()) : "now";
    return {
      ok: false,
      reason: `Commit ${(miss[0] ?? "").slice(0, 7)} isn't on ${repoId}'s remote as of ${t}${fetchedNow ? " (fetched just now)" : ""}. Check the hash.`,
    };
  }

  /** A fetch (or the running one), waited on for at most `ms`; a slow fetch carries on in the background. */
  async #waitFetch(
    repoId: string,
    trigger: FetchTrigger,
    ms: number,
  ): Promise<{ ok: boolean; reason?: string }> {
    const p = this.fetch(repoId, trigger);
    const sleep = this.#o.sleep ?? ((t: number) => new Promise<void>((res) => setTimeout(res, t).unref?.()));
    const r = await Promise.race([p, sleep(ms).then(() => undefined)]);
    if (r === undefined) return { ok: false, reason: "still running" };
    return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? "failed" };
  }

  // ---- Coding starts and trees ----

  /** Before every coding start: a fetch (unless one ended under 2 min ago), up to 5 min (§2.3). */
  async beforeStart(repoId: string): Promise<StartFetch> {
    const row = this.#o.book.get(repoId);
    const repo = this.#repo(repoId);
    if (!repo || row?.state !== "ready" || row.remote !== repo.remote)
      return { ok: false, reason: `${repoId}'s clone isn't ready, so nothing started` };
    const now = this.#now().getTime();
    if (
      row.lastFetchOkAt &&
      row.lastFetchAt === row.lastFetchOkAt &&
      now - Date.parse(row.lastFetchOkAt) < this.#b.recentMs
    )
      return { ok: true, fetchedNow: true };
    let reason: string | undefined;
    if (this.#stopped()) reason = "FUSHI is stopped";
    else if (this.#paused().paused) reason = "fetching is paused (low disk)";
    else {
      const f = await this.#waitFetch(repoId, "coding", this.#b.startWaitMs);
      if (f.ok) return { ok: true, fetchedNow: true };
      reason = f.reason;
    }
    const last = this.#o.book.get(repoId)?.lastFetchOkAt;
    const age = last ? this.#now().getTime() - Date.parse(last) : Number.POSITIVE_INFINITY;
    if (age <= this.#b.startFallbackMs)
      return { ok: true, fetchedNow: false, agoMs: age, ...(reason ? { error: reason } : {}) };
    return {
      ok: false,
      reason: `${repoId}'s clone is ${Number.isFinite(age) ? ago(age) : "never fetched"} old and fetching fails (${reason ?? "?"})`,
    };
  }

  /** Pins a tree's base in the clone (`refs/fushi/keep/<worktreeId>`), then runs `make` in the clone's queue. */
  async withKeep<T>(
    repoId: string,
    worktreeId: string,
    commit: string,
    make: () => Promise<T>,
  ): Promise<T | { ok: false; reason: string }> {
    const row = this.#o.book.get(repoId);
    if (row?.state !== "ready") return { ok: false, reason: `${repoId}'s clone isn't ready` };
    if (!FULL.test(commit) || !/^[A-Za-z0-9-]{1,64}$/.test(worktreeId))
      return { ok: false, reason: "bad keep ref" };
    return this.queue(repoId, async () => {
      const r = await this.#git(row.path, ["update-ref", keepRef(worktreeId), commit], 60_000);
      if (r.code !== 0) return { ok: false as const, reason: `keep ref: ${lastLine(r.stderr)}` };
      return make();
    });
  }

  /** Drops a tree's keep ref (its tree is gone). */
  async dropKeep(repoId: string, worktreeId: string): Promise<void> {
    const row = this.#o.book.get(repoId);
    if (!row || !isGitDir(row.path)) return;
    await this.queue(repoId, () => this.#git(row.path, ["update-ref", "-d", keepRef(worktreeId)], 60_000));
  }

  /** The clone's folder, when it is ready (Trees clones from it). */
  path(repoId: string): string | undefined {
    const row = this.#o.book.get(repoId);
    return row?.state === "ready" ? row.path : undefined;
  }

  /** The clone's `origin/<branch>` tip, when it has one. */
  async remoteTip(repoId: string, branch: string): Promise<string | undefined> {
    const p = this.path(repoId);
    if (!p) return undefined;
    const r = await this.#git(
      p,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`],
      60_000,
    );
    const h = r.stdout.trim();
    return r.code === 0 && FULL.test(h) ? h : undefined;
  }

  /** A commit in the clone, as a full hash (a short one resolved), or undefined. */
  async resolve(repoId: string, rev: string): Promise<string | undefined> {
    const p = this.path(repoId);
    if (!p) return undefined;
    const r = await this.#git(p, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], 60_000);
    const h = r.stdout.trim();
    return r.code === 0 && FULL.test(h) ? h : undefined;
  }

  // ---- Removal (journey g) ----

  #orphan(row: CloneRow, why: string): void {
    this.#o.book.update(row.repoId, { state: "orphaned" });
    this.#audit("clone.orphaned", "orphaned", { repoId: row.repoId }, why);
    void this.#deleteCard(row).catch((err: unknown) =>
      this.#log(`clones: delete card: ${(err as Error).message}`),
    );
  }

  #trees(repoId: string) {
    return worktreesIn(this.#o.db, HOLDING).filter((w) => w.repoId === repoId && w.layout === "clone");
  }

  #removals(): void {
    for (const row of this.#o.book.list()) {
      if (row.state !== "removing" || this.#trees(row.repoId).length > 0) continue;
      void this.queue(row.repoId, async () => this.#remove(row));
    }
  }

  /** Deletes the clone's folder: only `~/.fushi/repos/<id>`, only with no tree on it. */
  async #remove(row: CloneRow): Promise<boolean> {
    const want = join(this.#o.paths.reposDir, row.repoId);
    if (row.path !== want || !within(row.path, this.#o.paths.reposDir) || this.#trees(row.repoId).length > 0)
      return false;
    const bytes = row.sizeBytes ?? dirBytes(row.path);
    rmSync(row.path, { recursive: true, force: true });
    this.#o.book.delete(row.repoId);
    this.#audit("clone.removed", "removed", { repoId: row.repoId, bytes });
    await this.#say(`Deleted ${row.repoId}'s clone (${sizeText(bytes)}).`);
    return true;
  }

  async #deleteCard(row: CloneRow): Promise<void> {
    const using = this.#trees(row.repoId);
    const cardId = `delete:${row.repoId}`;
    const buttons: CardButton[] = [
      {
        label: using.length > 0 ? `Delete when ${using.length === 1 ? "it closes" : "they close"}` : "Delete",
        choice: "delete",
        style: "danger",
      },
      { label: "Keep", choice: "keep" },
    ];
    const size = sizeText(row.sizeBytes ?? dirBytes(row.path));
    const reasons = [
      `${size} at ${row.path}. ${
        using.length === 0
          ? "No coding session uses it"
          : `${using.length} coding session${using.length === 1 ? "" : "s"} still use${using.length === 1 ? "s" : ""} it`
      }; its repo memory stays.`,
    ];
    await sendOwnerCard({
      db: this.#o.db,
      owner: this.#o.owner,
      purpose: "repos",
      refId: cardId,
      choices: buttons.map((b) => b.choice),
      ttlMs: 7 * DAY,
      now: () => this.#now(),
      render: (token) => this.#card(`Delete ${row.repoId}'s clone?`, row.repoId, reasons, token, buttons),
    });
  }

  #card(
    title: string,
    repoId: string,
    reasons: string[],
    token: CardToken,
    buttons: CardButton[],
  ): Extract<OutboundMessage, { form: "approval" }> {
    return {
      form: "approval",
      title,
      summary: `repo ${repoId} · not in repos.yaml`,
      action: join(this.#o.paths.reposDir, repoId),
      reasons,
      token,
      buttons,
    };
  }

  /** The delete card's tap (the intake checked the owner and redeemed the token). */
  click(i: { cardId: string; choice: string; by: string }): void {
    const repoId = i.cardId.startsWith("delete:") ? i.cardId.slice("delete:".length) : "";
    void this.queue(repoId || "-", async () => {
      // The card must still wait for its answer: a second tap on it, or a stale one, changes nothing.
      const card = sentCard(this.#o.db, "repos", i.cardId);
      const clone = this.#o.book.get(repoId);
      const row = checkOwnerTap({
        row: clone && card ? { clone, card } : undefined,
        pending: (r) => r.card.waiting,
        choice: i.choice,
        choices: card?.choices ?? [],
        audit: { log: this.#o.audit, kind: "clone.card", by: i.by, refs: () => ({ repoId }) },
      })?.clone;
      if (!row) return;
      this.#audit("clone.card", i.choice, { repoId }, undefined, i.by);
      let resolved = "Nothing changed.";
      if (row.state === "orphaned") {
        if (i.choice === "delete") {
          const using = this.#trees(repoId).length;
          this.#o.book.update(repoId, { state: "removing" });
          if (using > 0)
            resolved = `✓ It goes when its coding session${using === 1 ? "" : "s"} close${using === 1 ? "s" : ""}.`;
          else
            resolved = (await this.#remove(this.#o.book.get(repoId) as CloneRow))
              ? "✓ Deleted."
              : "✗ It couldn't be deleted.";
        } else resolved = `Kept: \`/fushi repos\` lists it as not registered; it isn't fetched.`;
      }
      await this.#resolveCard(i.cardId, repoId, resolved);
    }).catch((err: unknown) => this.#log(`clones: card ${i.cardId}: ${(err as Error).message}`));
  }

  async #resolveCard(cardId: string, repoId: string, resolved: string): Promise<void> {
    const t = this.#o.db
      .prepare(
        `SELECT chat_id, message_id FROM card_tokens WHERE purpose = 'repos' AND ref_id = ? AND message_id IS NOT NULL
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(cardId) as { chat_id: string; message_id: string } | undefined;
    if (!t) return;
    const dead = issueCardToken(this.#o.db, {
      purpose: "repos",
      refId: cardId,
      chatId: t.chat_id,
      choices: [],
      ttlMs: 0,
      now: this.#now(),
    });
    const r = await this.#o.out.edit(
      t.chat_id,
      t.message_id,
      {
        ...this.#card(`Delete ${repoId}'s clone?`, repoId, [], dead, []),
        resolved,
        outcome: resolved.startsWith("✓") ? "approved" : resolved.startsWith("✗") ? "denied" : "cancelled",
      },
      { dmWith: this.#o.ownerId() },
    );
    if (r.ok) bindCardToken(this.#o.db, dead, t.message_id);
  }

  // ---- The owner's view: `/fushi repos`, `fushi repos` (repos.list), `repos fetch` ----

  /** Every registered repo and every clone FUSHI keeps, in id order. */
  async list(): Promise<CloneListing[]> {
    const out: CloneListing[] = [];
    const rows = new Map(this.#o.book.list().map((r) => [r.repoId, r]));
    const ids = [...new Set([...this.#o.repos().map((r) => r.id), ...rows.keys()])].sort();
    for (const id of ids) {
      const repo = this.#repo(id);
      const row = rows.get(id);
      const trees = this.#trees(id).length;
      if (repo && repo.remote === undefined) {
        out.push({ id, registered: true, state: "legacy", detail: "reads your checkout (no remote)", trees });
        continue;
      }
      if (!row) {
        out.push({ id, registered: true, state: "waiting", trees });
        continue;
      }
      const registered = repo !== undefined && repo.remote === row.remote;
      const branch = repo?.defaultBranch;
      const tip = row.state === "ready" && branch ? await this.remoteTip(id, branch) : undefined;
      out.push({
        id,
        registered,
        state: row.state,
        ...(row.state === "cloning"
          ? { detail: this.#progress.get(id) ?? row.waitReason ?? "starting" }
          : row.waitReason
            ? { detail: row.waitReason }
            : {}),
        ...(row.sizeBytes !== undefined ? { sizeBytes: row.sizeBytes } : {}),
        ...(row.lastFetchOkAt ? { lastFetchOkAt: row.lastFetchOkAt } : {}),
        ...(row.lastFetchError && (row.state === "failed" || row.failCount > 0)
          ? { lastFetchError: row.lastFetchError }
          : {}),
        ...(branch ? { defaultBranch: branch } : {}),
        ...(tip ? { tip } : {}),
        trees,
      });
    }
    return out;
  }

  /** `/fushi repos` and `fushi repos`: one line per repo. */
  lines(rows: readonly CloneListing[]): string[] {
    if (rows.length === 0) return ["No repos registered."];
    const now = this.#now().getTime();
    return rows.map((r) => {
      const parts = [r.id];
      if (r.state === "legacy") parts.push(r.detail ?? "reads your checkout");
      else if (!r.registered) parts.push("not registered");
      else if (r.state === "cloning") parts.push(`cloning ${r.detail ?? ""}`.trim());
      else if (r.state === "waiting") parts.push(r.detail === "disk" ? "waiting (disk)" : "waiting to clone");
      else if (r.state === "failed") parts.push(`clone failed: ${r.lastFetchError ?? "?"}`);
      else parts.push(r.state);
      if (r.sizeBytes !== undefined) parts.push(sizeText(r.sizeBytes));
      if (r.registered && r.state === "ready") {
        if (r.lastFetchOkAt) parts.push(`fetched ${ago(now - Date.parse(r.lastFetchOkAt))} ago`);
        if (r.lastFetchError) parts.push(`fetching fails: ${r.lastFetchError}`);
        if (r.tip && r.defaultBranch) parts.push(`${r.defaultBranch} ${r.tip.slice(0, 7)}…`);
      }
      if (r.trees > 0) parts.push(`${r.trees} tree${r.trees === 1 ? "" : "s"}`);
      return parts.join(" · ");
    });
  }

  /** `repos fetch <id>`: a fetch now, or a failed or waiting first clone tried again. */
  async fetchNow(repoId: string, by: string): Promise<{ ok: boolean; text: string }> {
    const repo = this.#repo(repoId);
    const row = this.#o.book.get(repoId);
    if (!repo || repo.remote === undefined)
      return {
        ok: false,
        text: repo
          ? `${repoId} has no remote: FUSHI doesn't fetch into your checkout.`
          : `${repoId} isn't a registered repo.`,
      };
    if (this.#stopped())
      return { ok: false, text: "FUSHI is stopped: nothing is fetched until `/fushi start all`." };
    const disk = this.#paused();
    if (disk.paused) return { ok: false, text: `Fetching is paused: ${gib(disk.freeBytes)} free.` };
    this.#audit("repo.fetch_asked", "asked", { repoId }, undefined, by);
    if (!row || row.state === "waiting" || row.state === "failed") {
      if (this.#firstClone) return { ok: true, text: `Another clone is running; ${repoId} is next.` };
      if (row) this.#o.book.update(repoId, { state: "waiting", reportedAt: null, waitReason: null });
      this.#allDue = true;
      this.#startFirstClone(disk.freeBytes);
      return { ok: true, text: `Cloning ${repoId} now.` };
    }
    if (row.state === "cloning")
      return { ok: true, text: `${repoId} is being cloned (${this.#progress.get(repoId) ?? "starting"}).` };
    if (row.state !== "ready")
      return { ok: false, text: `${repoId}'s clone isn't registered: it isn't fetched.` };
    const f = await this.fetch(repoId, "owner");
    if (!f.ok) return { ok: false, text: `${repoId}: the fetch failed (${f.reason}).` };
    const branch =
      f.before !== f.after && f.after
        ? `, ${repo.defaultBranch} ${(f.before ?? "none").slice(0, 7)}… → ${f.after.slice(0, 7)}…`
        : "";
    return { ok: true, text: `${repoId} fetched: ${f.moved} ref${f.moved === 1 ? "" : "s"} moved${branch}.` };
  }

  /** `/fushi repos [fetch <id>]` (the owner's DM). */
  async command(
    args: readonly string[],
    by: string,
    readOnly?: (id: string) => string | undefined,
  ): Promise<string> {
    const [verb, id, ...rest] = args;
    if (verb === undefined) {
      const rows = (await this.list()).map((r) => {
        const why = readOnly?.(r.id);
        return why ? { ...r, readOnly: why } : r;
      });
      const lines = this.lines(rows);
      const ro = rows.filter((r) => r.readOnly).map((r) => `${r.id} stays read-only: ${r.readOnly}.`);
      return ["Repos:", ...lines, ...ro].join("\n");
    }
    if (verb === "fetch" && id !== undefined && rest.length === 0) return (await this.fetchNow(id, by)).text;
    return "Usage: `/fushi repos` · `/fushi repos fetch <id>`";
  }

  /** fushid's line in the owner's DM. */
  async #say(text: string): Promise<SendOutcome> {
    try {
      return await this.#o.owner.send({ form: "text", text });
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /** @internal ProgressMessage's send and edit. */
  async sendOrEdit(
    ref: { chatId: string; messageId: string } | undefined,
    text: string,
  ): Promise<{ chatId: string; messageId: string } | undefined> {
    if (ref) {
      const r = await this.#o.out.edit(
        ref.chatId,
        ref.messageId,
        { form: "text", text },
        { dmWith: this.#o.ownerId() },
      );
      return r.ok ? ref : ref;
    }
    const r = await this.#say(text);
    return r.ok ? { chatId: r.sent.chatId, messageId: r.sent.messageId } : undefined;
  }
}

/** One DM message per first clone, edited at most once a minute (the last edit always goes). */
class ProgressMessage {
  readonly #c: Clones;
  readonly #every: number;
  readonly #now: () => Date;
  #ref: { chatId: string; messageId: string } | undefined;
  #last = 0;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(c: Clones, _id: string, every: number, now: () => Date) {
    this.#c = c;
    this.#every = every;
    this.#now = now;
  }

  /** `throttled`: a progress line, dropped when the last edit was under a minute ago; `final`: always sent. */
  say(text: string, throttled = false, final = false): Promise<unknown> {
    const now = this.#now().getTime();
    if (throttled && !final && this.#ref && now - this.#last < this.#every) return Promise.resolve();
    this.#last = now;
    this.#chain = this.#chain.then(async () => {
      this.#ref = await this.#c.sendOrEdit(this.#ref, text);
    });
    return this.#chain;
  }
}

class CloneFailure extends Error {}

class CloneStopped extends Error {
  readonly why: "stopped" | "disk";
  constructor(why: "stopped" | "disk") {
    super(why);
    this.why = why;
  }
}

export const keepRef = (worktreeId: string): string => `refs/fushi/keep/${worktreeId}`;

/** The refspecs fetched into the clone: every branch, or `follow` plus the default branch. */
export function fetchSpecs(repo: Pick<ResolvedRepo, "follow" | "defaultBranch">): string[] {
  if (!repo.follow || repo.follow.length === 0) return ["+refs/heads/*:refs/remotes/origin/*"];
  return [...new Set([repo.defaultBranch, ...repo.follow])].map(
    (b) => `+refs/heads/${b}:refs/remotes/origin/${b}`,
  );
}

/** The seed's refspecs: the checkout's copy of `origin` only, narrowed as the fetch is (Q2). */
function seedSpecs(repo: Pick<ResolvedRepo, "follow" | "defaultBranch">): string[] {
  if (!repo.follow || repo.follow.length === 0) return ["+refs/remotes/origin/*:refs/remotes/origin/*"];
  return [...new Set([repo.defaultBranch, ...repo.follow])].map(
    (b) => `+refs/remotes/origin/${b}:refs/remotes/origin/${b}`,
  );
}

/** A bare repo or `.git` (files only). */
export function isGitDir(gitDir: string): boolean {
  try {
    return statSync(join(gitDir, "HEAD")).isFile() && statSync(join(gitDir, "objects")).isDirectory();
  } catch {
    return false;
  }
}

/** A first clone's estimate: the size of the checkout's `.git/objects`, read as files (journey f). */
function estimateOf(repo: Pick<ResolvedRepo, "ownerGitDir">): number | undefined {
  if (!repo.ownerGitDir || !isGitDir(repo.ownerGitDir)) return undefined;
  return dirBytes(join(repo.ownerGitDir, "objects"));
}

/** Bytes of the files under `dir` (symlinks not followed). */
export function dirBytes(dir: string): number {
  let total = 0;
  const walk = (p: string, depth: number) => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isFile()) total += st.size;
    else if (st.isDirectory() && depth < 32) {
      let names: string[] = [];
      try {
        names = readdirSync(p);
      } catch {}
      for (const n of names) walk(join(p, n), depth + 1);
    }
  };
  walk(dir, 0);
  return total;
}

/** Branches under the prefix in the owner's `.git`, read as files (loose refs and packed-refs). */
function ownerBranches(gitDir: string, prefix: string): string[] {
  const out = new Set<string>();
  const root = join(gitDir, "refs", "heads");
  const walk = (dir: string, rel: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      const r = rel === "" ? n : `${rel}/${n}`;
      try {
        if (lstatSync(p).isDirectory()) walk(p, r);
        else if (r.startsWith(prefix)) out.add(r);
      } catch {}
    }
  };
  walk(root, "");
  try {
    for (const line of readFileSync(join(gitDir, "packed-refs"), "utf8").split("\n")) {
      const m = / refs\/heads\/(.+)$/.exec(line);
      if (m?.[1]?.startsWith(prefix)) out.add(m[1]);
    }
  } catch {}
  return [...out].sort();
}

/** The worktree folders the owner's `.git` knows of (its `worktrees/<name>/gitdir` files). */
function ownerWorktrees(gitDir: string): string[] {
  const root = join(gitDir, "worktrees");
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    try {
      const f = readFileSync(join(root, n, "gitdir"), "utf8").trim();
      out.push(f.endsWith("/.git") ? f.slice(0, -5) : f);
    } catch {}
  }
  return out;
}

function movedRefs(a: Map<string, string>, b: Map<string, string>): number {
  let n = 0;
  for (const [k, v] of b) if (a.get(k) !== v) n++;
  for (const k of a.keys()) if (!b.has(k)) n++;
  return n;
}

/** git's progress line, `Receiving objects:  41% (…), 580.00 MiB | 4.20 MiB/s`. */
export function parseProgress(chunk: string): { percent: string; text: string } | undefined {
  const lines = chunk.split(/[\r\n]+/).reverse();
  for (const l of lines) {
    const m =
      /Receiving objects:\s+(\d+)%[^,]*(?:,\s*([\d.]+ [KMG]iB))?(?:\s*\|\s*([\d.]+ [KMG]iB\/s))?/.exec(l);
    if (m?.[1]) {
      const size = m[2]?.replace(/\.\d+ /, " ");
      return {
        percent: `${m[1]}%`,
        text: [`${m[1]}% of objects`, ...(size ? [size] : []), ...(m[3] ? [m[3]] : [])].join(", "),
      };
    }
  }
  return undefined;
}

function notReady(id: string, row: CloneRow | undefined): string {
  if (!row || row.state === "waiting")
    return row?.waitReason === "disk"
      ? `${id}'s clone waits for disk space: try again later.`
      : `${id} is still being cloned: try again in a few minutes.`;
  if (row.state === "cloning")
    return `${id} is still being cloned (${row.waitReason ?? "starting"}): try again in a few minutes.`;
  if (row.state === "failed")
    return `${id}'s clone failed (${row.lastFetchError ?? "?"}): the owner was told.`;
  return `${id}'s clone isn't registered any more.`;
}

function hint(reason: string, remote: string): string {
  const host = hostOf(remote);
  if (/Permission denied \(publickey/i.test(reason))
    return ` Is your SSH agent unlocked? For a new host, run \`ssh -T ${sshTarget(remote)}\` once in a terminal.`;
  if (/Host key verification failed/i.test(reason))
    return ` For a new host, run \`ssh -T ${sshTarget(remote)}\` once in a terminal.`;
  if (/Could not resolve host/i.test(reason)) return " Is the network (or the VPN) up?";
  if (/\b40[13]\b|Authentication failed/i.test(reason)) return ` Check your credential helper for ${host}.`;
  return "";
}

function sshTarget(remote: string): string {
  const scp = /^([^@/]+@)?([^:/]+):/.exec(remote);
  if (scp) return `${scp[1] ?? ""}${scp[2]}`;
  try {
    const u = new URL(remote);
    return `${u.username ? `${u.username}@` : ""}${u.hostname}`;
  } catch {
    return remote;
  }
}

function hostOf(remote: string): string {
  if (remote.startsWith("/")) return remote;
  const scp = /^(?:[^@/]+@)?([^:/]+):/.exec(remote);
  if (scp?.[1] && !remote.includes("://")) return scp[1];
  try {
    return new URL(remote).hostname;
  } catch {
    return remote;
  }
}

function lastLine(text: string): string {
  const lines = text
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^(remote: )?(Counting|Compressing|Receiving|Resolving|Enumerating)/.test(l));
  const fatal = lines.find((l) => /^(fatal|error):/.test(l));
  const pick = lines.find((l) =>
    /Permission denied|Host key|Could not resolve|denied|not found|401|403/i.test(l),
  );
  return (pick ?? fatal ?? lines.at(-1) ?? "git failed").replace(/^(fatal|error): /, "").slice(0, 300);
}

/** "1.4 GB", "580 MB", "12 KB". */
export function sizeText(bytes: number | undefined): string {
  if (bytes === undefined) return "size unknown";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** "7 min", "1 h 29 min", "2 days". */
export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) {
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r === 0 ? `${h} h` : `${h} h ${r} min`;
  }
  return `${Math.round(m / (24 * 60))} days`;
}

function duration(ms: number): string {
  if (ms < MIN) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return ago(ms);
}

function everyText(minutes: number): string {
  return minutes === 60 ? "hour" : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

/** This machine's local time: "09:12" today, "11-16 18:40" another day. */
export function clock(at: Date, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString()
    ? hm
    : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${hm}`;
}
