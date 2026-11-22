// The workspace tools (owner decision 2026-11-18, walkthrough workspace.md): live facts about FUSHI's repos
// and coding trees for a session, so it never has to guess them, and the owner-approved changes to them.
//   - `workspace` (read): one view built from the same sources as `/fushi repos` (the loaded registry and
//     its refusals, Clones' listing) and the coding trees' rows, scoped by profile: the owner sees
//     everything, a coding session its own repo and tree, a group session the ids, names and purposes of the
//     repos open to groups, and no paths;
//   - `workspace_fetch {repo}`: fetches FUSHI's clone now (once a minute per repo) and says the new tip; a
//     repo that reads the owner's checkout is never fetched;
//   - `workspace_request {action, …}` (`clone`, `convert`, `import`, `remove`, `close`, `rename`; `install`
//     is ../sessions/install.ts): planned here (`plan`: what the card shows, or why it can't be asked) and
//     run here after the owner's tap (`run`), the plan checked again against what the card showed.
// Repos are keyed by `id` everywhere (immutable); `name` is a display field (default the id). A tool's
// `repo` may be the id or an unambiguous name.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { stampOf } from "../config/load.ts";
import { isLocalRemote, type ResolvedRepo, remoteProblem } from "../config/schema.ts";
import { matchesAny } from "../network/hosts.ts";
import { profileDef, type SessionProfile } from "../sessions/profile-registry.ts";
import type { CloneListing, FetchOutcome } from "./clones.ts";
import { folderInode, LOCAL_REMOTE_READ, originUrlOf, type RepoRefusal, within } from "./repos.ts";
import { type RepoChange, validBranchName, writeRepos } from "./reposfile.ts";
import type { TreeFact } from "./starter.ts";

/** Code hosts a `clone` may name besides the internal hosts. */
export const KNOWN_CODE_HOSTS: readonly string[] = [
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
];
/**
 * A `workspace` view shows a failed fetch's error (git's last line, which may quote the remote's text): the
 * one line in it that isn't FUSHI's own state, so the session is marked when it shows (safeguards §4).
 */
export const FETCH_ERROR_SHOWN = /stale: fetching fails \(/;
/** One fetch per repo per this long (`workspace_fetch`). */
export const FETCH_EVERY_MS = 60_000;

export type WorkspaceProfile = SessionProfile;

/** Whose view: the profile, and a coding session's own repo and tree. */
export interface WorkspaceScope {
  profile: WorkspaceProfile;
  /** A coding session's own repo. */
  repoId?: string;
  /** A coding session: its own tree is the one whose session it is. */
  sessionId?: string;
}

export interface WorkspaceOptions {
  repos: {
    current(): readonly ResolvedRepo[];
    refused(): readonly RepoRefusal[];
    fetchConfig(): { everyMinutes: number };
  };
  clones: {
    list(): Promise<CloneListing[]>;
    fetch(repoId: string, trigger: "owner"): Promise<FetchOutcome>;
    fetchNow(repoId: string, by: string): Promise<{ ok: boolean; text: string }>;
  };
  /** The coding trees and their close (the coding desk). */
  coding?: { treeFacts(): Promise<TreeFact[]>; closeTree(worktreeId: string, by: string): Promise<string> };
  reposFile: string;
  /** FUSHI's runtime home (`~/.fushi`). */
  fushiHome: string;
  home?: string;
  internalHosts: () => readonly string[];
  /** Every folder a session may write now (temp folders, granted folders): an import may not sit in one. */
  sessionWritable: () => readonly string[];
  now?: () => Date;
  newId?: () => string;
}

/** What a `workspace_request` card shows, and what its run checks again. */
export interface RequestPlan {
  title: string;
  /** The exact change, one line. */
  action: string;
  reasons: string[];
  /** The Approve button's word. */
  run: string;
  /** The held call's risk line. */
  hold: string;
  /** The registry change, for the actions that write repos.yaml. */
  change?: RepoChange;
  /** The file's stamp when planned: the write is refused if it moved. */
  stamp: string;
  /** For `close`: the tree. */
  worktreeId?: string;
}

export type PlanResult = { ok: true; plan: RequestPlan } | { ok: false; reason: string };

const ago = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 120) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

export class Workspace {
  readonly #o: WorkspaceOptions;
  readonly #now: () => Date;
  readonly #fetched = new Map<string, number>();
  /** The plan each held request's card showed, by its input. */
  readonly #planned = new Map<string, RequestPlan>();

  constructor(o: WorkspaceOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
  }

  #home(): string {
    return this.#o.home ?? homedir();
  }

  /** The repo a `repo` argument names: its id, or a name only one repo has. */
  resolveRepo(
    ref: unknown,
    scope?: WorkspaceScope,
  ): { ok: true; repo: ResolvedRepo } | { ok: false; reason: string } {
    if (typeof ref !== "string" || ref.trim() === "") return { ok: false, reason: "name the repo (its id)" };
    const all = this.#visible(scope);
    const byId = all.find((r) => r.id === ref);
    if (byId) return { ok: true, repo: byId };
    const named = all.filter((r) => r.name.toLowerCase() === ref.trim().toLowerCase());
    if (named.length === 1) return { ok: true, repo: named[0] as ResolvedRepo };
    if (named.length > 1)
      return {
        ok: false,
        reason: `"${ref.slice(0, 60)}" names ${named.length} repos (${named.map((r) => r.id).join(", ")}): ask the owner which, then pass its id`,
      };
    return {
      ok: false,
      reason: `no repo "${ref.slice(0, 60)}"${all.length > 0 ? ` (repos: ${all.map((r) => r.id).join(", ")})` : ""}`,
    };
  }

  /** The repos a scope sees, by its profile's reach (./profile-registry.ts `repos`). */
  #visible(scope?: WorkspaceScope): ResolvedRepo[] {
    const all = [...this.#o.repos.current()];
    const reach = scope ? profileDef(scope.profile).repos : "all";
    switch (reach) {
      case "all":
        return all;
      case "own":
        return all.filter((r) => r.id === scope?.repoId);
      case "groupRead":
        return all.filter((r) => r.groupRead);
      default: {
        const _unknown: never = reach;
        return [];
      }
    }
  }

  // ---- `workspace` ----

  /** The live view for `scope`, as text the session reads. */
  async view(scope: WorkspaceScope): Promise<string> {
    const repos = this.#visible(scope);
    const reach = profileDef(scope.profile).repos;
    // Repos open to groups: their ids, names and purposes only (and, for a reach this doesn't know, the
    // same short view of the none it sees).
    if (reach !== "all" && reach !== "own") {
      if (repos.length === 0) return "No repos are open to this group.";
      return [
        "Repos open to this group (live, from fushid):",
        ...repos.map((r) => `- ${r.id} · name: ${r.name}${r.purpose ? ` · purpose: ${r.purpose}` : ""}`),
      ].join("\n");
    }
    const listing = new Map((await this.#o.clones.list()).map((l) => [l.id, l]));
    const refused = this.#o.repos.refused();
    const every = this.#o.repos.fetchConfig().everyMinutes;
    const now = this.#now().getTime();
    const lines: string[] = ["Repos (live, from fushid; facts about your workspace come from here):"];
    if (repos.length === 0) lines.push("- none registered");
    for (const r of repos) lines.push(...this.#repoLines(r, listing.get(r.id), refused, every, now));
    if (reach === "all")
      for (const why of refused.filter((x) => !repos.some((r) => r.id === x.repo)))
        lines.push(`- ${why.repo} · not loaded: ${why.reason}`);
    const trees = (await this.#o.coding?.treeFacts()) ?? [];
    const mine = reach === "own" ? trees.filter((t) => t.sessionId === scope.sessionId) : trees;
    lines.push("Coding trees:");
    if (mine.length === 0) lines.push("- none");
    for (const t of mine) {
      const parts = [
        `- ${t.repoId} · branch ${t.branch}`,
        `path ${t.path}`,
        t.dirty === undefined ? "clean or dirty: unknown" : t.dirty ? "dirty (uncommitted changes)" : "clean",
        t.kept ? `kept (${t.kept})` : t.state,
        ...(t.keepUntil ? [`kept until ${t.keepUntil.slice(0, 16).replace("T", " ")}`] : []),
        `setup ${t.setup ?? "none"}`,
        `id ${t.worktreeId}`,
      ];
      lines.push(parts.join(" · "));
    }
    return lines.join("\n");
  }

  #repoLines(
    r: ResolvedRepo,
    l: CloneListing | undefined,
    refused: readonly RepoRefusal[],
    every: number,
    now: number,
  ): string[] {
    const why =
      refused.find((x) => x.repo === r.id)?.reason ??
      (isLocalRemote(r.remote) ? LOCAL_REMOTE_READ : undefined);
    const head = `- ${r.id} · name: ${r.name}${r.purpose ? ` · purpose: ${r.purpose}` : ""}`;
    const allow = `allow: ${r.allow}${why ? ` (read-only: ${why})` : ""}${r.groupRead ? "" : " · owner-only (groups can't read it)"}`;
    if (r.remote === undefined) {
      const tip = refTip(r.gitDir, r.defaultBranch);
      return [
        head,
        `  kind: reads your checkout (FUSHI has no clone of it) · path: ${r.checkout ?? dirname(r.gitDir)} · git dir: ${r.gitDir}`,
        `  default branch: ${r.defaultBranch} at ${tip ?? "unknown"} (your checkout's own ref)`,
        "  last fetch: never: FUSHI doesn't fetch your checkout · freshness: as fresh as your checkout; its origin may be ahead",
        `  ${allow} · state: legacy`,
      ];
    }
    const path = r.clone?.path ?? r.gitDir;
    const state = l?.state ?? r.clone?.state ?? "waiting";
    const lastOk = l?.lastFetchOkAt ?? r.clone?.lastFetchOkAt;
    const age = lastOk ? now - Date.parse(lastOk) : undefined;
    const freshness =
      state !== "ready"
        ? `not ready (${state}${l?.detail ? `: ${l.detail}` : ""})`
        : l?.lastFetchError
          ? `stale: fetching fails (${l.lastFetchError})`
          : age === undefined
            ? "unknown: never fetched"
            : age <= 2 * every * 60_000
              ? `fresh: fetched ${ago(age)}, every ${every} min`
              : `stale: last fetched ${ago(age)}, due every ${every} min`;
    return [
      head,
      `  kind: FUSHI's own clone of ${r.remote} · path: ${path}${r.checkout ? ` · your checkout: ${r.checkout}` : ""}`,
      `  default branch: ${r.defaultBranch} at ${l?.tip ?? "unknown"}`,
      `  last fetch: ${lastOk ? `${lastOk} (${ago(age as number)})` : "never"} · freshness: ${freshness}`,
      `  ${allow} · state: ${state}${l?.trees ? ` · ${l.trees} coding tree${l.trees === 1 ? "" : "s"}` : ""}`,
    ];
  }

  // ---- `workspace_fetch` ----

  /** Fetches FUSHI's clone of `ref` now (once a minute per repo) and says the default branch's new tip. */
  async fetch(ref: unknown, scope: WorkspaceScope, by: string): Promise<{ ok: boolean; text: string }> {
    const r = this.resolveRepo(ref, scope);
    if (!r.ok) return { ok: false, text: r.reason };
    const repo = r.repo;
    if (repo.remote === undefined)
      return {
        ok: false,
        text: `${repo.id} reads your checkout: FUSHI never fetches it. Fetch it yourself (\`git -C ${repo.checkout ?? dirname(repo.gitDir)} fetch\`), or ask to convert it to FUSHI's own clone.`,
      };
    const now = this.#now().getTime();
    const last = this.#fetched.get(repo.id);
    if (last !== undefined && now - last < FETCH_EVERY_MS)
      return {
        ok: false,
        text: `${repo.id} was fetched ${Math.round((now - last) / 1000)} s ago: once a minute per repo. \`workspace\` shows its tip.`,
      };
    this.#fetched.set(repo.id, now);
    const f = await this.#o.clones.fetchNow(repo.id, by);
    const tip = (await this.#o.clones.list()).find((l) => l.id === repo.id)?.tip;
    return {
      ok: f.ok,
      text: `${f.text}${tip ? ` ${repo.defaultBranch} is now at ${tip}.` : ""}`,
    };
  }

  // ---- `workspace_request` ----

  /** What the owner's card shows for `input`, or why it can't be asked (no card then). */
  plan(input: Record<string, unknown>): PlanResult {
    const p = this.#plan(input);
    if (p.ok) this.#planned.set(requestKeyOf(input), p.plan);
    return p;
  }

  /** The card for a held request (the approval desk), as planned. */
  card(input: Record<string, unknown>): RequestPlan | undefined {
    return this.#planned.get(requestKeyOf(input)) ?? (this.#plan(input) as { plan?: RequestPlan }).plan;
  }

  #plan(input: Record<string, unknown>): PlanResult {
    const stamp = stampOf(this.#o.reposFile);
    const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : undefined);
    switch (input.action) {
      case "clone":
        return this.#planClone(str("remote"), str("defaultBranch"), str("name"), str("purpose"), stamp);
      case "convert":
        return this.#planConvert(input.repo, stamp);
      case "import":
        return this.#planImport(str("path"), str("name"), stamp);
      case "remove":
        return this.#planRemove(input.repo, stamp);
      case "rename":
        return this.#planRename(input.repo, str("name"), stamp);
      case "close":
        return { ok: false, reason: "a close is planned with the trees: use `planClose`" };
      default:
        return {
          ok: false,
          reason: "the actions are clone, convert, import, remove, close, rename and install",
        };
    }
  }

  /** `close` needs the trees (async): planned here, then held like the others. */
  async planClose(input: Record<string, unknown>): Promise<PlanResult> {
    const trees = (await this.#o.coding?.treeFacts()) ?? [];
    const ref = typeof input.tree === "string" ? input.tree.trim() : "";
    const hits = trees.filter((t) => t.worktreeId === ref || t.branch === ref);
    if (hits.length !== 1)
      return {
        ok: false,
        reason:
          hits.length === 0
            ? `no open coding tree "${ref.slice(0, 80)}" (\`workspace\` lists them with their ids)`
            : `"${ref.slice(0, 80)}" names ${hits.length} trees: pass its id`,
      };
    const t = hits[0] as TreeFact;
    const plan: RequestPlan = {
      title: `Close the coding tree \`${t.branch}\` (${t.repoId})?`,
      action: `close ${t.worktreeId} (${t.path})`,
      reasons: [
        `"${t.label}": ${t.dirty === true ? "it has uncommitted changes, so you'll get the keep card" : t.dirty === false ? "clean" : "clean or dirty unknown"}.`,
        "Its session ends; the tree goes when it is clean and pushed, else the keep card asks. The PR and the remote branch stay.",
      ],
      run: "Close",
      hold: `workspace: closes the coding tree ${t.branch} of ${t.repoId}`,
      stamp: stampOf(this.#o.reposFile),
      worktreeId: t.worktreeId,
    };
    this.#planned.set(requestKeyOf(input), plan);
    return { ok: true, plan };
  }

  #newId(): string {
    const ids = new Set(this.#o.repos.current().map((r) => r.id));
    for (let i = 0; i < 20; i++) {
      const id = this.#o.newId?.() ?? `r-${randomBytes(2).toString("hex")}`;
      if (!ids.has(id)) return id;
    }
    return `r-${randomBytes(4).toString("hex")}`;
  }

  #nameProblem(name: string | undefined, except?: string): string | undefined {
    if (name === undefined) return undefined;
    if (name === "" || name.length > 60 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name))
      return "a name is one line of at most 60 printable characters";
    const clash = this.#o.repos
      .current()
      .find((r) => r.id !== except && (r.name.toLowerCase() === name.toLowerCase() || r.id === name));
    return clash ? `"${name}" is already ${clash.id}'s name` : undefined;
  }

  #planClone(
    remote: string | undefined,
    branch: string | undefined,
    name: string | undefined,
    purpose: string | undefined,
    stamp: string,
  ): PlanResult {
    if (!remote)
      return { ok: false, reason: "`remote` is the repo's URL (git@host:path, ssh://… or https://…)" };
    const bad = remoteProblem(remote);
    if (bad) return { ok: false, reason: bad };
    const host = remoteHost(remote);
    if (host === undefined)
      return { ok: false, reason: "a clone is from a code host; a folder on this machine is an `import`" };
    const hosts = [...this.#o.internalHosts(), ...KNOWN_CODE_HOSTS];
    if (!matchesAny(host, hosts))
      return { ok: false, reason: `${host} is neither an internal host nor a known code host` };
    const existing = this.#o.repos.current().find((r) => r.remote === remote);
    if (existing) return { ok: false, reason: `${remote} is already ${existing.id}` };
    const defaultBranch = branch ?? "main";
    if (!validBranchName(defaultBranch))
      return { ok: false, reason: `\`${defaultBranch}\` isn't a branch name` };
    const display = name ?? basename(remote.replace(/\.git$/, "").replace(/:/g, "/"));
    const nameBad = this.#nameProblem(display);
    if (nameBad) return { ok: false, reason: nameBad };
    if (purpose !== undefined && (purpose.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(purpose)))
      return { ok: false, reason: "a purpose is one line of at most 200 printable characters" };
    const id = this.#newId();
    return {
      ok: true,
      plan: {
        title: `Clone \`${remote}\` into FUSHI's workspace?`,
        action: `repos.yaml: new repo ${id} (${display}), remote ${remote}, default branch ${defaultBranch}`,
        reasons: [
          `FUSHI makes its own clone under ~/.fushi/repos/${id} and fetches it on its schedule. Read only: no coding sessions until you set \`allow: code\`.`,
          "Owner-only: group sessions can't read it (`groupRead: false`).",
        ],
        run: "Clone",
        hold: `workspace: adds repo ${id} cloned from ${remote}`,
        change: {
          op: "add",
          entry: {
            id,
            name: display,
            ...(purpose ? { purpose } : {}),
            remote,
            defaultBranch,
            allow: "read",
            groupRead: false,
          },
        },
        stamp,
      },
    };
  }

  #planConvert(ref: unknown, stamp: string): PlanResult {
    const r = this.resolveRepo(ref);
    if (!r.ok) return r;
    const repo = r.repo;
    if (repo.remote !== undefined) return { ok: false, reason: `${repo.id} is FUSHI's own clone already` };
    const origin = repo.legacyGitDir ? originUrlOf(repo.legacyGitDir) : undefined;
    if (!origin) return { ok: false, reason: `${repo.id}'s checkout has no \`origin\` to clone from` };
    const bad = remoteProblem(origin);
    if (bad) return { ok: false, reason: `its origin ${origin}: ${bad}` };
    const host = remoteHost(origin);
    if (host !== undefined && !matchesAny(host, [...this.#o.internalHosts(), ...KNOWN_CODE_HOSTS]))
      return {
        ok: false,
        reason: `its origin's host ${host} is neither an internal host nor a known code host`,
      };
    const dup = this.#o.repos.current().find((x) => x.remote === origin);
    if (dup) return { ok: false, reason: `${origin} is already ${dup.id}` };
    return {
      ok: true,
      plan: {
        title: `Move \`${repo.id}\` to FUSHI's own clone?`,
        action: `repos.yaml: ${repo.id} gets \`remote: ${origin}\` (your checkout's origin)`,
        reasons: [
          `The first clone is seeded from your checkout's copy of origin (${repo.checkout ?? dirname(repo.gitDir)}), then fetched; reads move to it when it is ready. Your checkout is never written.`,
          "`gitDir` stays: rename it to `checkout` later, as the runbook says.",
        ],
        run: "Move",
        hold: `workspace: gives ${repo.id} its own clone from ${origin}`,
        change: { op: "remote", id: repo.id, remote: origin },
        stamp,
      },
    };
  }

  #planImport(path: string | undefined, name: string | undefined, stamp: string): PlanResult {
    const g = this.importCheck(path);
    if (!g.ok) return g;
    const { real, gitDir, origin, inode, branch } = g;
    const display = name ?? basename(real);
    const nameBad = this.#nameProblem(display);
    if (nameBad) return { ok: false, reason: nameBad };
    const id = this.#newId();
    return {
      ok: true,
      plan: {
        title: `Import \`${real}\` as a FUSHI clone?`,
        action: `repos.yaml: new repo ${id} (${display}), cloned from the folder ${gitDir}, default branch ${branch}`,
        reasons: [
          `Real path: ${real}; git dir: ${gitDir}. FUSHI clones from it and never writes it.`,
          `origin (unverified: read from the repo's own config): ${origin ?? "none"}.`,
          "Read only and owner-only (`groupRead: false`). The folder is checked to be this one (device and inode) at every load.",
          "Coding needs its code-host remote: while `remote:` is the folder, it stays read only even with `allow: code`.",
        ],
        run: "Import",
        hold: `workspace: imports the folder ${real} as repo ${id}`,
        change: {
          op: "add",
          entry: {
            id,
            name: display,
            remote: gitDir,
            remoteInode: inode,
            defaultBranch: branch,
            allow: "read",
            groupRead: false,
          },
        },
        stamp,
      },
    };
  }

  /**
   * The import checks (workspace.md §3): the real path with no symlink anywhere on it; a `.git` file's
   * `gitdir:` and any `commondir` followed, every check applied to the real git dir; never inside FUSHI's
   * home, `/tmp` or a folder a session can write; no repo registered at the same real path.
   */
  importCheck(
    path: string | undefined,
  ):
    | { ok: true; real: string; gitDir: string; origin: string | undefined; inode: string; branch: string }
    | { ok: false; reason: string } {
    if (!path) return { ok: false, reason: "`path` is the repo's folder on this machine" };
    const home = this.#home();
    const abs = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
    if (!isAbsolute(abs)) return { ok: false, reason: "`path` must be absolute (or start with ~/)" };
    const real = resolve(abs);
    const link = symlinkOn(real);
    if (link) return { ok: false, reason: `${link} is a symlink: name the real folder` };
    let gitDir: string;
    const dotGit = join(real, ".git");
    if (isDir(dotGit)) gitDir = dotGit;
    else if (isFile(dotGit)) {
      const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) ?? "");
      if (!m?.[1]) return { ok: false, reason: `${dotGit} is a file without a \`gitdir:\` line` };
      gitDir = resolve(real, m[1].trim());
    } else if (isGitDirAt(real)) gitDir = real;
    else return { ok: false, reason: `${real} isn't a git repo` };
    const commondir = readText(join(gitDir, "commondir"))?.trim();
    if (commondir) gitDir = resolve(gitDir, commondir);
    const gitLink = symlinkOn(gitDir);
    if (gitLink) return { ok: false, reason: `its git dir goes through a symlink (${gitLink})` };
    if (!isGitDirAt(gitDir)) return { ok: false, reason: `${gitDir} isn't a git dir` };
    const forbidden = [this.#o.fushiHome, "/tmp", "/private/tmp", ...this.#o.sessionWritable()].map((p) =>
      resolve(p),
    );
    for (const p of [real, gitDir])
      for (const f of forbidden)
        if (within(p, f) || within(p, realOr(f)))
          return { ok: false, reason: `${p} is inside ${f}, which FUSHI or a session can write` };
    for (const r of this.#o.repos.current()) {
      const theirs = [
        r.checkout,
        r.legacyGitDir,
        r.gitDir,
        r.clone?.path,
        r.remote?.startsWith("/") ? r.remote : undefined,
      ]
        .filter((x): x is string => typeof x === "string")
        .map(realOr);
      if (theirs.some((t) => t === real || t === gitDir || within(gitDir, t) || within(t, gitDir)))
        return { ok: false, reason: `${real} is already registered as ${r.id}` };
    }
    const inode = folderInode(gitDir);
    if (!inode) return { ok: false, reason: `${gitDir} can't be read as a plain folder` };
    const head = readText(join(gitDir, "HEAD"))?.trim() ?? "";
    const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? "main";
    if (!validBranchName(branch))
      return { ok: false, reason: `its HEAD names \`${branch}\`, not a branch name` };
    return { ok: true, real, gitDir, origin: originUrlOf(gitDir), inode, branch };
  }

  #planRemove(ref: unknown, stamp: string): PlanResult {
    const r = this.resolveRepo(ref);
    if (!r.ok) return r;
    const repo = r.repo;
    return {
      ok: true,
      plan: {
        title: `Remove \`${repo.id}\` (${repo.name}) from FUSHI's repos?`,
        action: `repos.yaml: remove the entry ${repo.id}`,
        reasons: [
          repo.remote === undefined
            ? "It reads your checkout: nothing is deleted, FUSHI only stops reading it."
            : "FUSHI's clone is deleted on your tap on the next card, after its last coding tree closes; its repo memory stays.",
          "Your own checkout is never touched.",
        ],
        run: "Remove",
        hold: `workspace: removes repo ${repo.id} from repos.yaml`,
        change: { op: "remove", id: repo.id },
        stamp,
      },
    };
  }

  #planRename(ref: unknown, name: string | undefined, stamp: string): PlanResult {
    const r = this.resolveRepo(ref);
    if (!r.ok) return r;
    if (name === undefined) return { ok: false, reason: "`name` is the new display name" };
    const bad = this.#nameProblem(name, r.repo.id);
    if (bad) return { ok: false, reason: bad };
    if (name === r.repo.name) return { ok: false, reason: `${r.repo.id} is called "${name}" already` };
    return {
      ok: true,
      plan: {
        title: `Rename \`${r.repo.id}\` to “${name}”?`,
        action: `repos.yaml: ${r.repo.id}'s name: ${name}`,
        reasons: [`Only the display name changes; the id ${r.repo.id} stays the key everywhere.`],
        run: "Rename",
        hold: `workspace: renames ${r.repo.id} to ${name}`,
        change: { op: "rename", id: r.repo.id, name },
        stamp,
      },
    };
  }

  /** Runs an approved request: the plan made again must match what the card showed. */
  async run(input: Record<string, unknown>, by: string): Promise<{ ok: boolean; text: string }> {
    const key = requestKeyOf(input);
    const shown = this.#planned.get(key);
    if (!shown) return { ok: false, text: "no card was shown for this request: ask again" };
    this.#planned.delete(key);
    if (input.action === "close") {
      if (!shown.worktreeId || !this.#o.coding) return { ok: false, text: "coding trees aren't available" };
      return { ok: true, text: await this.#o.coding.closeTree(shown.worktreeId, by) };
    }
    const again = this.#plan(input);
    if (!again.ok) return { ok: false, text: `not done: ${again.reason}` };
    if (!sameChange(again.plan.change, shown.change))
      return { ok: false, text: "not done: what it would change now differs from the card: ask again" };
    const change = shown.change as RepoChange;
    const w = writeRepos(this.#o.reposFile, change, { expectStamp: shown.stamp });
    if (!w.ok) return { ok: false, text: `not done: ${w.reason}` };
    switch (change.op) {
      case "add": {
        const f = await this.#o.clones.fetchNow(change.entry.id, by);
        return {
          ok: true,
          text: `Added ${change.entry.id} (${change.entry.name ?? change.entry.id}). ${f.text}`,
        };
      }
      case "remote": {
        const f = await this.#o.clones.fetchNow(change.id, by);
        return { ok: true, text: `${change.id} now has \`remote: ${change.remote}\`. ${f.text}` };
      }
      case "remove":
        return {
          ok: true,
          text: `Removed ${change.id} from repos.yaml. If FUSHI had a clone of it, the owner gets a card to delete it.`,
        };
      case "rename":
        return { ok: true, text: `${change.id} is now called "${change.name}".` };
    }
  }
}

/** The key a request's plan is remembered by: its input, canonical. */
export function requestKeyOf(input: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(input)
      .sort()
      .map((k) => [k, input[k]]),
  );
}

/** The same registry change, ignoring a new entry's generated id (made again at the run). */
function sameChange(a: RepoChange | undefined, b: RepoChange | undefined): boolean {
  if (!a || !b || a.op !== b.op) return false;
  if (a.op === "add" && b.op === "add") {
    const { id: _a, ...ra } = a.entry;
    const { id: _b, ...rb } = b.entry;
    return JSON.stringify(ra) === JSON.stringify(rb);
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A network remote's host, or undefined for a local path. */
export function remoteHost(remote: string): string | undefined {
  if (remote.startsWith("/") || remote.startsWith("~/")) return undefined;
  if (remote.includes("://")) {
    try {
      return new URL(remote).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }
  return /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):/.exec(remote)?.[1]?.toLowerCase();
}

/** The first symlink on `p` (itself or an ancestor), or undefined. */
function symlinkOn(p: string): string | undefined {
  const parts = resolve(p)
    .split(sep)
    .filter((x) => x !== "");
  let cur = "";
  for (const part of parts) {
    cur = `${cur}/${part}`;
    try {
      if (lstatSync(cur).isSymbolicLink()) return cur;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p: string) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};
const isGitDirAt = (p: string) =>
  isFile(join(p, "HEAD")) && isDir(join(p, "objects")) && existsSync(join(p, "refs"));
const readText = (p: string): string | undefined => {
  try {
    return statSync(p).size > 64 * 1024 ? undefined : readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};
const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** A branch's tip from a git dir's files (loose ref, then packed-refs); no git command runs. */
export function refTip(gitDir: string, branch: string): string | undefined {
  const loose = readText(join(gitDir, "refs", "heads", branch))?.trim();
  if (loose && /^[0-9a-f]{40}$/.test(loose)) return loose;
  const packed = readText(join(gitDir, "packed-refs")) ?? "";
  for (const line of packed.split("\n")) {
    const [sha, ref] = line.split(" ");
    if (ref === `refs/heads/${branch}` && sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}
