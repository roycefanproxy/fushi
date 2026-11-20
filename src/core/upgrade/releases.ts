// Which releases can be installed (upgrade walkthrough §2.1, §2.3; journeys h, j, k): annotated
// `vMAJOR.MINOR.PATCH` tags of FUSHI's GitHub repo (`upgrade.github`) on `main`, never moved (the
// `release_tags` ledger keeps the first commit each tag was seen on), not live, with a published GitHub
// Release that isn't marked pre-release (tools/release.sh publishes it once the release installs; marking
// it pre-release later withdraws it), and on the right side of the schema floor both ways: the target can
// run on the registry, and the live version can run on what the target leaves (so a trial that doesn't
// confirm falls back safely). Tags only: no commit, no branch.
//
// A scan asks GitHub as little as it can (60 requests an hour without a token): the tag list and the
// release list (one request each), each tag object not seen before (immutable: its sha names its content),
// and whether a tag's commit is on main until GitHub once says it is (main only grows). The scan is kept
// (`~/.fushi/releases/scan.json`), so `/fushi status` and an unreachable GitHub use the last one, release
// states included.
import type { Db } from "../registry/index.ts";
import {
  type Download,
  listDownloads,
  readDownload,
  readScan,
  type Scan,
  type ScanTag,
  writeScan,
} from "./cache.ts";
import { type GitHub, GitHubError, type ReleaseRef } from "./github.ts";
import { compareSemver, parseSemver, type Semver } from "./semver.ts";

export { compareSemver, parseSemver, type Semver } from "./semver.ts";

/**
 * `ci run 4420… (PR #5) · node 26.11.0 · schema 20 · floor 19` (tools/release.sh), or an older
 * `tests: mac 23 · ci run …` or `tests: 1834 (run twice) · …`; `tests` is the count an older release ran
 * on the Mac (none since CI runs the [mac] tests).
 */
export function parseTagMessage(message: string): { tests?: number; schema?: number; floor?: number } {
  const n = (re: RegExp) => {
    const m = message.match(re);
    return m ? Number(m[1]) : undefined;
  };
  const tests = n(/\btests: (?:mac )?(\d+)/);
  const schema = n(/\bschema (\d+)/);
  const floor = n(/\bfloor (\d+)/);
  return {
    ...(tests !== undefined ? { tests } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(floor !== undefined ? { floor } : {}),
  };
}

export interface ReleaseTag {
  tag: string;
  semver: Semver | undefined;
  /** The commit it points at (peeled). */
  commit: string;
  annotated: boolean;
  /** The tagger date (annotated) or the commit date. */
  date: string;
  message: string;
  schema?: number;
  floor?: number;
  tests?: number;
  /** Its GitHub Release (ScanTag.release): undefined when there is none a caller without a token sees. */
  release?: "published" | "prerelease";
}

// ---- The ledger ----

export interface LedgerRow {
  tag: string;
  commit: string;
  firstSeenAt: string;
  movedTo?: string;
}

export function ledgerRow(db: Db, tag: string): LedgerRow | undefined {
  const r = db
    .prepare("SELECT tag, commit_sha, first_seen_at, moved_to FROM release_tags WHERE tag = ?")
    .get(tag) as
    | { tag: string; commit_sha: string; first_seen_at: string; moved_to: string | null }
    | undefined;
  return r
    ? {
        tag: r.tag,
        commit: r.commit_sha,
        firstSeenAt: r.first_seen_at,
        ...(r.moved_to ? { movedTo: r.moved_to } : {}),
      }
    : undefined;
}

/**
 * A sighting of `tag` on `commit`: the first one is recorded; a later one on another commit marks the tag
 * moved (for good). Returns the ledger's row after.
 */
export function sightTag(
  db: Db,
  tag: string,
  commit: string,
  at: Date,
): LedgerRow & { newlyMoved?: boolean } {
  db.prepare(
    "INSERT INTO release_tags (tag, commit_sha, first_seen_at) VALUES (?, ?, ?) ON CONFLICT (tag) DO NOTHING",
  ).run(tag, commit, at.toISOString());
  const row = ledgerRow(db, tag) as LedgerRow;
  if (row.commit !== commit && row.movedTo !== commit) {
    db.prepare("UPDATE release_tags SET moved_to = ?, moved_seen_at = ? WHERE tag = ?").run(
      commit,
      at.toISOString(),
      tag,
    );
    return { ...row, movedTo: commit, newlyMoved: true };
  }
  return row;
}

/** Every tag in the ledger, newest first: `/fushi status` and an unreachable GitHub use it. */
export function ledgerTags(db: Db): LedgerRow[] {
  return (
    db.prepare("SELECT tag, commit_sha, first_seen_at, moved_to FROM release_tags").all() as Array<{
      tag: string;
      commit_sha: string;
      first_seen_at: string;
      moved_to: string | null;
    }>
  )
    .map((r) => ({
      tag: r.tag,
      commit: r.commit_sha,
      firstSeenAt: r.first_seen_at,
      ...(r.moved_to ? { movedTo: r.moved_to } : {}),
    }))
    .sort((a, b) => {
      const x = parseSemver(a.tag);
      const y = parseSemver(b.tag);
      return x && y ? compareSemver(y, x) : b.tag.localeCompare(a.tag);
    });
}

// ---- The checks ----

export interface LiveFacts {
  /** The live commit (12 characters or more). */
  commit: string;
  /** The live version's tag (`v0.2.0`), when it is a release. */
  tag?: string;
  /** The schema the live code knows. */
  schema: number;
  /** The registry's floor. */
  floor: number | undefined;
}

export type Refusal =
  | "not_semver"
  | "pre_release"
  | "lightweight"
  | "moved"
  | "not_main"
  | "live"
  | "withdrawn"
  | "unreleased"
  | "pre_floor"
  | "below_floor"
  | "needs_first";

export type Assessment =
  | { ok: true; tag: ReleaseTag; direction: "up" | "back" }
  | { ok: false; tag: ReleaseTag; code: Refusal; text: string };

const short = (c: string) => c.slice(0, 7);

/**
 * Why `tag` can't be installed for its GitHub Release, in the owner's words; undefined when its Release is
 * published and not marked pre-release. Shared by the chat's checks and tools/github-release.ts.
 */
export function releaseRefusal(
  tag: string,
  release: "published" | "prerelease" | undefined,
): { code: "withdrawn" | "unreleased"; text: string } | undefined {
  if (release === "published") return undefined;
  return release === "prerelease"
    ? {
        code: "withdrawn",
        text: `${tag} was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked.`,
      }
    : {
        code: "unreleased",
        text: `${tag} has no published GitHub Release. Only published releases are installed.`,
      };
}
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/**
 * §2.3 for one tag, in order. `ledger` is the tag's row after this sighting; `onMain` its ancestry;
 * `others` the tags that pass these same checks from live (to name the release a floor needs first, or the
 * oldest that works from here): a tag off `main`, moved or lightweight is never named.
 */
export function assess(
  t: ReleaseTag,
  live: LiveFacts,
  facts: { pinned: boolean; ledger: LedgerRow | undefined; onMain: boolean; others: readonly ReleaseTag[] },
): Assessment {
  const no = (code: Refusal, text: string): Assessment => ({ ok: false, tag: t, code, text });
  if (!t.semver) return no("not_semver", `${t.tag} isn't a release tag (vMAJOR.MINOR.PATCH).`);
  if (t.semver.pre && !facts.pinned)
    return no("pre_release", `${t.tag} is a pre-release: it is installed only when named.`);
  if (!t.annotated)
    return no("lightweight", `${t.tag} isn't an annotated release tag (tools/release.sh makes those).`);
  const ledger = facts.ledger;
  if (ledger && (ledger.movedTo !== undefined || !sameCommit(ledger.commit, t.commit))) {
    const now = ledger.movedTo ?? t.commit;
    const next = { ...t.semver, patch: t.semver.patch + 1 };
    delete next.pre;
    return no(
      "moved",
      `${t.tag} moved on GitHub (was ${short(ledger.commit)}, now ${short(now)}). I won't install a moved tag: release a new version (v${next.major}.${next.minor}.${next.patch}).`,
    );
  }
  if (!facts.onMain)
    return no("not_main", `${t.tag} (${short(t.commit)}) isn't on main. Only commits on main are installed.`);
  if (sameCommit(t.commit, live.commit)) return no("live", `${t.tag} is already live.`);
  const unpublished = releaseRefusal(t.tag, t.release);
  if (unpublished) return no(unpublished.code, unpublished.text);
  if (t.schema === undefined || t.floor === undefined)
    return no(
      "pre_floor",
      `${t.tag} predates schema floors and can't run on this registry. Going back to it means a restore at the terminal (\`tools/deploy-live.sh --restore <backup> ${t.tag}\`), losing everything since that backup.`,
    );
  if (live.floor !== undefined && t.schema < live.floor)
    return no(
      "below_floor",
      `${t.tag} can't run on this registry: a later release removed things it needs (schema floor ${live.floor}; ${t.tag} knows ${t.schema}). Going back that far means restoring a backup from before then and losing everything since. That's done at the terminal: \`tools/deploy-live.sh --restore <backup> ${t.tag}\`.${oldestOk(facts.others, live, t.tag)}`,
    );
  if (t.floor > live.schema) {
    const first = facts.others
      .filter(
        (o) =>
          o.annotated &&
          o.semver &&
          !o.semver.pre &&
          o.schema !== undefined &&
          o.schema >= (t.floor as number),
      )
      .filter((o) => o.floor !== undefined && o.floor <= live.schema)
      .sort((a, b) => compareSemver(a.semver as Semver, b.semver as Semver))[0];
    const liveName = live.tag ?? "the live version";
    return no(
      "needs_first",
      `${t.tag} needs ${first ? first.tag : `a release that knows schema ${t.floor}`} first (its schema floor is ${t.floor}; ${liveName} knows ${live.schema}).${first ? ` \`/fushi upgrade ${first.tag}\`, then ${t.tag}.` : ""}`,
    );
  }
  const liveSemver = live.tag ? parseSemver(live.tag) : undefined;
  const direction = liveSemver && compareSemver(t.semver, liveSemver) < 0 ? "back" : "up";
  return { ok: true, tag: t, direction };
}

/** " `/fushi upgrade vX` is the oldest that works from here." (journey h 2′), or nothing. */
function oldestOk(others: readonly ReleaseTag[], live: LiveFacts, not: string): string {
  const ok = others
    .filter(
      (o) =>
        o.tag !== not &&
        o.annotated &&
        o.semver &&
        !o.semver.pre &&
        o.schema !== undefined &&
        o.floor !== undefined &&
        (live.floor === undefined || o.schema >= live.floor) &&
        o.floor <= live.schema &&
        !sameCommit(o.commit, live.commit),
    )
    .sort((a, b) => compareSemver(a.semver as Semver, b.semver as Semver))[0];
  return ok ? ` \`/fushi upgrade ${ok.tag}\` is the oldest that works from here.` : "";
}

/** A release a check refused: one newer than the release `/fushi upgrade` offers is named, never silent. */
export type Skipped = Extract<Assessment, { ok: false }>;

/** The first sentence of an assessment's text, without its full stop. */
export const firstSentence = (text: string): string => text.split(/\.(?:\s|$)/)[0] ?? text;

/**
 * The card's lines for releases newer than the one offered and refused (newest first): "Newer, not offered:
 * v0.3.1 (b71e0a4) isn't on main.", each the assessment's own first sentence; at most `max`, then "+N more".
 */
export function skippedLines(skipped: readonly Skipped[], max = 3): string[] {
  const lines = skipped.slice(0, max).map((s) => `Newer, not offered: ${firstSentence(s.text)}.`);
  if (skipped.length > max) lines.push(`+${skipped.length - max} more`);
  return lines;
}

/** Plain releases (no pre-release) above the live one, newest first. */
export function newer(tags: readonly ReleaseTag[], liveTag: string | undefined): ReleaseTag[] {
  const live = liveTag ? parseSemver(liveTag) : undefined;
  return tags
    .filter((t) => t.semver && !t.semver.pre && (!live || compareSemver(t.semver, live) > 0))
    .sort((a, b) => compareSemver(b.semver as Semver, a.semver as Semver));
}

// ---- The scan of GitHub ----

export interface Moved {
  tag: string;
  was: string;
  now: string;
}

type Audit = {
  write(e: { actor: string; kind: string; decision: string; refs: Record<string, unknown> }): void;
};

/** The ledger has `release_tags` (a registry from before migration 19 doesn't). */
export function hasLedger(db: Db): boolean {
  return (
    (
      db
        .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'release_tags'")
        .get() as {
        n: number;
      }
    ).n === 1
  );
}

/**
 * A scan of GitHub, saved as the last one: every `v*` semver tag with its commit, message and date (tag
 * objects already seen are reused), whether the commit is on `branch` (asked until it is), its GitHub
 * Release's state (the release list, read every scan: a Release can be withdrawn), and each
 * annotated tag sighted into the ledger (`db`, when it has one): a tag now on another commit than first seen
 * comes back in `moved`. Throws a GitHubError when GitHub can't be read; the last scan then stays.
 */
export async function refreshScan(o: {
  github: GitHub;
  home: string;
  branch: string;
  db?: Db;
  audit?: Audit;
  now: Date;
  /**
   * This tag only (tools/release.sh's install check): the tag list asked for its name alone, and only its
   * tag object and on-main compare, so a scan is the same few requests whatever the number of tags. The
   * other tags of the last scan stay as they were (not marked gone); the release list is read in full,
   * unless `onlyRelease` already says that tag's state (GitHub's latest Release: published), when it isn't
   * read at all and the other tags keep the states they had.
   */
  only?: string;
  onlyRelease?: "published";
}): Promise<{ scan: Scan; moved: Moved[] }> {
  const prev = readScan(o.home, o.github.repo);
  const refs = (await o.github.tags(o.only)).filter((r) => o.only === undefined || r.name === o.only);
  const known = o.only !== undefined && o.onlyRelease !== undefined;
  const released = known
    ? new Map([[o.only as string, o.onlyRelease as "published"]])
    : releaseStates(await o.github.releases());
  const tags: ScanTag[] = [];
  for (const ref of refs) {
    if (!parseSemver(ref.name)) continue;
    const was = prev?.tags.find((t) => t.tag === ref.name);
    let t: ScanTag;
    if (ref.type === "tag") {
      if (was && was.type === "tag" && was.object === ref.sha) t = { ...was };
      else {
        try {
          const obj = await o.github.tag(ref.sha);
          t = {
            tag: ref.name,
            object: ref.sha,
            type: "tag",
            commit: obj.commit,
            message: obj.message,
            date: obj.date,
          };
        } catch (err) {
          // A tag of a tag, or of a tree: no release can come of it.
          if (err instanceof GitHubError && err.kind === "refused") continue;
          throw err;
        }
      }
      delete t.gone;
      if (!(was?.onMain && was.commit === t.commit)) {
        delete t.onMain;
        if (await o.github.onBranch(t.commit, o.branch)) t.onMain = true;
      }
    } else if (ref.type === "commit") {
      t = { tag: ref.name, object: ref.sha, type: "commit", commit: ref.sha, message: "", date: "" };
    } else continue;
    tags.push(t);
  }
  for (const t of prev?.tags ?? [])
    if (!tags.some((x) => x.tag === t.tag))
      tags.push(o.only === undefined || t.tag === o.only ? { ...t, gone: true } : { ...t });
  // A tag deleted on GitHub keeps the state its Release last had (GitHub turns that Release into a draft).
  for (const t of tags) {
    if (known && t.tag !== o.only) continue;
    const r = released.get(t.tag);
    if (r) t.release = r;
    else if (!t.gone) delete t.release;
  }
  const scan: Scan = { repo: o.github.repo, at: o.now.toISOString(), tags };
  writeScan(o.home, scan);
  const moved: Moved[] = [];
  if (o.db && hasLedger(o.db))
    for (const t of tags) {
      if (t.type !== "tag" || t.gone || (o.only !== undefined && t.tag !== o.only)) continue;
      const row = sightTag(o.db, t.tag, t.commit, o.now);
      if (row.newlyMoved) {
        moved.push({ tag: t.tag, was: row.commit, now: t.commit });
        o.audit?.write({
          actor: "fushid",
          kind: "release.tag_moved",
          decision: "refused",
          refs: { tag: t.tag, was: row.commit, now: t.commit },
        });
      }
    }
  return { scan, moved };
}

/**
 * Each tag's Release state: `published` when one Release of it is neither a draft nor a pre-release, else
 * `prerelease` when one is a published pre-release; a draft (listed only to a token that can push) counts
 * as none.
 */
function releaseStates(list: readonly ReleaseRef[]): Map<string, "published" | "prerelease"> {
  const out = new Map<string, "published" | "prerelease">();
  for (const r of list) {
    if (r.draft) continue;
    if (!r.prerelease) out.set(r.tag, "published");
    else if (!out.has(r.tag)) out.set(r.tag, "prerelease");
  }
  return out;
}

/** A scan's tag as the checks read it. */
export function releaseTag(t: ScanTag): ReleaseTag {
  const annotated = t.type === "tag";
  return {
    tag: t.tag,
    semver: parseSemver(t.tag),
    commit: t.commit,
    annotated,
    date: t.date,
    message: annotated ? t.message.trim() : "",
    ...(annotated ? parseTagMessage(t.message) : {}),
    ...(t.release ? { release: t.release } : {}),
  };
}

// ---- The releases of FUSHI's GitHub repo ----

export interface ReleasesOptions {
  db: Db;
  /** FUSHI's home: the scan and the downloads live in `releases/`. */
  home: string;
  /** The repo `upgrade.github` names now (read live). */
  github: () => GitHub;
  /** The repo's main branch: `main`. */
  branch?: () => string;
  audit?: Audit;
  now?: () => Date;
}

export class Releases {
  readonly #o: ReleasesOptions;

  constructor(o: ReleasesOptions) {
    this.#o = o;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  get repo(): string {
    return this.#o.github().repo;
  }

  /** A scan of GitHub now (`/fushi upgrade`, hourly, `fushi releases fetch`); tags it found moved. */
  async fetch(): Promise<{ ok: boolean; reason?: string; moved: Moved[] }> {
    try {
      const r = await refreshScan({
        github: this.#o.github(),
        home: this.#o.home,
        branch: this.#o.branch?.() ?? "main",
        db: this.#o.db,
        ...(this.#o.audit ? { audit: this.#o.audit } : {}),
        now: this.#now(),
      });
      return { ok: true, moved: r.moved };
    } catch (err) {
      return { ok: false, reason: (err as Error).message, moved: [] };
    }
  }

  /** When the last successful scan was, if any. */
  scannedAt(): Date | undefined {
    const s = readScan(this.#o.home, this.repo);
    return s ? new Date(s.at) : undefined;
  }

  /** Every tag of the last scan, each sighted into the ledger and assessed against `live`. No request. */
  async scan(live: LiveFacts, pinned?: string): Promise<Assessment[]> {
    const tags = (readScan(this.#o.home, this.repo)?.tags ?? []).map((t) => ({
      t: releaseTag(t),
      onMain: t.onMain === true,
    }));
    const at = this.#now();
    const seen: Array<{ t: ReleaseTag; ledger: LedgerRow | undefined; onMain: boolean }> = [];
    const ledgered = hasLedger(this.#o.db);
    for (const { t, onMain } of tags) {
      if (!t.semver) continue;
      const ledger = !ledgered
        ? undefined
        : t.annotated
          ? sightTag(this.#o.db, t.tag, t.commit, at)
          : ledgerRow(this.#o.db, t.tag);
      if (ledger && "newlyMoved" in ledger && ledger.newlyMoved)
        this.#o.audit?.write({
          actor: "fushid",
          kind: "release.tag_moved",
          decision: "refused",
          refs: { tag: t.tag, was: ledger.commit, now: t.commit },
        });
      seen.push({ t, ledger, onMain });
    }
    // The releases a refusal may name: those installable from live by every check, never one off main.
    const installable = seen
      .filter((x) => assess(x.t, live, { pinned: false, ledger: x.ledger, onMain: x.onMain, others: [] }).ok)
      .map((x) => x.t);
    return seen.map((x) =>
      assess(x.t, live, {
        pinned: x.t.tag === pinned,
        ledger: x.ledger,
        onMain: x.onMain,
        others: installable,
      }),
    );
  }

  /**
   * `/fushi upgrade`: the highest plain release above live that passes every check; or why the newest
   * one doesn't (`refused`), or none above live (`none`). `skipped`: the releases newer than the one named
   * (or, for `none`, above live) that a check refused, newest first, so none is passed over in silence; a
   * lightweight tag isn't one (as a pre-release isn't: `newer` leaves those out). A tag off main is never
   * the `refused` one, but it is skipped.
   */
  async pick(
    live: LiveFacts,
  ): Promise<
    | { kind: "ok"; a: Extract<Assessment, { ok: true }>; skipped: Skipped[] }
    | { kind: "none"; skipped: Skipped[] }
    | { kind: "refused"; a: Skipped; skipped: Skipped[] }
  > {
    const all = await this.scan(live);
    const above = newer(
      all.map((a) => a.tag),
      live.tag,
    ).map((t) => all.find((a) => a.tag === t) as Assessment);
    const told = (xs: Assessment[]) => xs.filter((a): a is Skipped => !a.ok && a.code !== "lightweight");
    const ok = above.findIndex((a) => a.ok);
    if (ok >= 0)
      return {
        kind: "ok",
        a: above[ok] as Extract<Assessment, { ok: true }>,
        skipped: told(above.slice(0, ok)),
      };
    const first = above.findIndex((a) => !a.ok && a.code !== "lightweight" && a.code !== "not_main");
    return first >= 0
      ? { kind: "refused", a: above[first] as Skipped, skipped: told(above.slice(0, first)) }
      : { kind: "none", skipped: told(above) };
  }

  /**
   * Plain `/fushi upgrade`, the quick way: GitHub's latest Release (`GET /repos/R/releases/latest`, the
   * newest published one not marked pre-release) proposes the candidate, and only that tag is scanned (its
   * ref, its tag object unless seen, its on-main compare unless known), then assessed by every check here.
   * About 4 requests whatever the number of tags. `fallback` when the full scan must answer instead: no
   * Release (404), a latest that isn't a release above live, a refusal (so the reply can say what's wrong,
   * with the "Newer, not offered" lines), or GitHub failing (`unreachable` then says why, for the offline
   * path). Nothing newer than the latest Release is looked at here: no such tag is installable.
   */
  async latest(live: LiveFacts): Promise<
    | { kind: "ok"; a: Extract<Assessment, { ok: true }>; moved: Moved[] }
    | {
        kind: "fallback";
        why: "none" | "not_newer" | "refused" | "error";
        reason?: string;
        unreachable?: boolean;
      }
  > {
    const gh = this.#o.github();
    try {
      const rel = await gh.latestRelease();
      if (!rel) return { kind: "fallback", why: "none" };
      const v = parseSemver(rel.tag);
      const liveV = live.tag ? parseSemver(live.tag) : undefined;
      if (!v || v.pre || rel.draft || rel.prerelease || (liveV && compareSemver(v, liveV) <= 0))
        return { kind: "fallback", why: "not_newer" };
      const r = await refreshScan({
        github: gh,
        home: this.#o.home,
        branch: this.#o.branch?.() ?? "main",
        db: this.#o.db,
        ...(this.#o.audit ? { audit: this.#o.audit } : {}),
        now: this.#now(),
        only: rel.tag,
        onlyRelease: "published",
      });
      const a = await this.pin(live, rel.tag);
      return a?.ok && a.direction === "up"
        ? { kind: "ok", a, moved: r.moved }
        : { kind: "fallback", why: "refused" };
    } catch (err) {
      return {
        kind: "fallback",
        why: "error",
        reason: (err as Error).message,
        unreachable: err instanceof GitHubError && err.kind === "unreachable",
      };
    }
  }

  /** `/fushi upgrade vX.Y.Z`: that tag, older or newer; undefined when the last scan doesn't have it. */
  async pin(live: LiveFacts, tag: string): Promise<Assessment | undefined> {
    return (await this.scan(live, tag)).find((a) => a.tag.tag === tag);
  }

  /** The card's changes `from..to` from GitHub; undefined when it can't say (offline, an unknown commit). */
  async subjects(from: string, to: string): Promise<{ lines: string[]; more: number } | undefined> {
    if (!/^[0-9a-f]{40}$/.test(from) || !/^[0-9a-f]{40}$/.test(to)) return undefined;
    try {
      return await this.#o.github().subjects(from, to);
    } catch {
      return undefined;
    }
  }

  /** The download of `commit` kept for an install without GitHub (journey l 2′), if any. */
  downloaded(commit: string): Download | undefined {
    return readDownload(this.#o.home, this.repo, commit);
  }

  /** Every download kept, newest release first. */
  downloads(): Download[] {
    return listDownloads(this.#o.home, this.repo);
  }
}
