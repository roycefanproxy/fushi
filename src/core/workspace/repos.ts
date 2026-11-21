// The repo registry as loaded (T12, walkthrough coding.md §2.1, Q9; repo-clones.md §2.1): `~/.fushi/repos.yaml`
// re-read by its stamp at every use, like the ACL, so a change never waits for a restart, and again whenever
// a clone's state changes (G9). An entry with a `remote` reads FUSHI's own clone once it is ready, and the
// legacy `gitDir` (if any) until then; an entry without one reads the owner's `.git` as before and is never
// fetched. A `code` entry needs a ready clone, checked by reading files only (no git command runs in the
// owner's checkout): the clone is a git dir, the default branch resolves there, and its `writable` paths stay
// clear of the home, the runtime home, `~/.ssh`, `~/.claude`, LaunchAgents, its checkout and the other repos.
// A failing `code` entry loads as `read` and the owner is told why, once. So does a `code` entry whose
// `remote` is a folder on this machine (an imported repo): a push there would run that repo's own receiving side
// (its hooks and config) outside the sandbox, so coding needs the repo's code-host remote. A legacy `code`
// entry that passes T12's checks keeps its open coding sessions in the owner's checkout (Q5) but starts none.
// A file that doesn't parse keeps the last valid registry and holds new coding starts.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import type { AuditLog } from "../audit/index.ts";
import { ConfigError, type Paths, resolveRepo, stampOf } from "../config/load.ts";
import {
  FetchConfig,
  isLocalRemote,
  RepoRegistry,
  type ResolvedRepo,
  remoteProblem,
} from "../config/schema.ts";
import type { CloneRow } from "../registry/clones.ts";
import { secretReadDenies } from "../sessions/profiles.ts";

/** Why a repo whose `remote` is a folder on this machine stays `read` (the owner's line, the `workspace` view). */
export const LOCAL_REMOTE_READ = "its remote is a folder on this machine; coding needs its code-host remote";

export interface RepoRefusal {
  repo: string;
  reason: string;
}

/** The clone rows as RepoSource reads them (Clones' CloneBook): a version that moves on every write. */
export interface CloneView {
  version(): number;
  get(repoId: string): CloneRow | undefined;
}

export interface RepoSourceOptions {
  file: string;
  paths: Pick<Paths, "persona" | "personaDir" | "home"> & Partial<Pick<Paths, "reposDir" | "worktreesDir">>;
  audit: Pick<AuditLog, "write">;
  /** fushid's line in the owner's DM. */
  notify?: (text: string) => void;
  /** The owner's home (tests). */
  home?: string;
  /** FUSHI's clones (repo-clones.md): each entry's read path and `allow` follow its clone's state. */
  clones?: CloneView;
}

/** Whether `p` is `dir` or inside it. */
export function within(p: string, dir: string): boolean {
  const r = relative(dir, p);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && r !== "..");
}

export class RepoSource {
  readonly #o: RepoSourceOptions;
  #repos: ResolvedRepo[] = [];
  #refused: RepoRefusal[] = [];
  #fetch = FetchConfig.parse({});
  #raw: RepoRegistry | undefined;
  #stamp = "";
  #version = -1;
  #badStamp: string | undefined;
  #invalid: string | undefined;
  /** The lines the owner was told at the last load: only new ones are sent. */
  #told = new Set<string>();

  constructor(options: RepoSourceOptions) {
    this.#o = options;
    this.#load(true);
  }

  /** The registry now: the last valid load (re-read first when the file or a clone's state changed). */
  current(): readonly ResolvedRepo[] {
    this.#load(false);
    return this.#repos;
  }

  get(id: string): ResolvedRepo | undefined {
    return this.current().find((r) => r.id === id);
  }

  /** Why new coding starts are held: the file doesn't parse. Undefined when it does. */
  invalid(): string | undefined {
    this.#load(false);
    return this.#invalid;
  }

  /** Entries that stay `read` (or were dropped), and why. */
  refused(): readonly RepoRefusal[] {
    this.#load(false);
    return this.#refused;
  }

  /** `fetch.everyMinutes` of the last valid file. */
  fetchConfig(): FetchConfig {
    this.#load(false);
    return this.#fetch;
  }

  #load(first: boolean): void {
    const file = this.#o.file;
    const stamp = stampOf(file);
    const version = this.#o.clones?.version() ?? 0;
    const fileChanged = stamp !== this.#stamp && stamp !== this.#badStamp;
    if (!fileChanged && version === this.#version) return;
    let raw: RepoRegistry;
    if (fileChanged) {
      try {
        raw = readRegistry(file);
      } catch (err) {
        this.#badStamp = stamp;
        this.#invalid = (err as Error).message.slice(0, 300);
        this.#o.audit.write({
          actor: "fushid",
          kind: "repos.invalid",
          decision: "held",
          reason: this.#invalid,
        });
        this.#o.notify?.(
          `\`repos.yaml\` doesn't parse (${this.#invalid}): coding starts are held until it does.`,
        );
        if (this.#raw === undefined || version === this.#version) return;
        raw = this.#raw;
      }
    } else {
      if (this.#raw === undefined) return;
      raw = this.#raw;
    }
    this.#version = version;
    const before = this.#summary();
    const { repos, refused, notes } = checkRegistry(
      raw,
      this.#o.paths,
      this.#o.home ?? homedir(),
      this.#o.clones ? (id) => this.#o.clones?.get(id) : undefined,
    );
    this.#repos = repos;
    this.#refused = refused;
    this.#fetch = raw.fetch;
    this.#raw = raw;
    if (fileChanged && stamp !== this.#badStamp) {
      this.#stamp = stamp;
      this.#badStamp = undefined;
      this.#invalid = undefined;
      this.#o.audit.write({
        actor: "fushid",
        kind: "repos.loaded",
        decision: "loaded",
        refs: { repos: repos.length, code: repos.filter((r) => r.allow === "code").length },
      });
    }
    const lines: string[] = [];
    if (!first && this.#summary() !== before)
      lines.push(repos.length === 0 ? "Repo registry: no repos." : `Repo registry: ${this.#summary()}.`);
    const told = new Set<string>();
    for (const r of refused) {
      const line = `${r.repo} stays read-only: ${r.reason}.`;
      told.add(line);
      if (this.#told.has(line)) continue;
      this.#o.audit.write({
        actor: "fushid",
        kind: "repos.refused",
        decision: "read",
        reason: r.reason,
        refs: { repo: r.repo },
      });
      lines.push(line);
    }
    for (const n of notes) {
      told.add(n);
      if (!this.#told.has(n)) lines.push(n);
    }
    this.#told = told;
    if (lines.length > 0) this.#o.notify?.(lines.join("\n"));
  }

  #summary(): string {
    return this.#repos
      .map((r) => {
        const cloning = r.clone !== undefined && r.clone.state !== "ready" ? ", cloning" : "";
        return `${r.id} (${r.allow === "code" ? "coding" : "read code"}${cloning})`;
      })
      .join(", ");
  }
}

function readRegistry(file: string): RepoRegistry {
  if (!existsSync(file)) return RepoRegistry.parse({});
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError((err as Error).message.split("\n")[0] ?? "not YAML");
  }
  const r = RepoRegistry.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new ConfigError(`${i?.path.join(".") || "repos"}: ${i?.message ?? "invalid"}`);
  }
  return r.data;
}

/**
 * Resolves and checks every entry; a failing `code` entry is kept as `read`, a bad path drops it. With the
 * clone rows (`clone`), an entry with a `remote` reads its clone once that is ready (repo-clones.md §2.1);
 * `notes` are the owner's one-time lines about the move (journey h).
 */
export function checkRegistry(
  raw: RepoRegistry,
  paths: Pick<Paths, "persona" | "personaDir" | "home"> & Partial<Pick<Paths, "reposDir" | "worktreesDir">>,
  home: string,
  clone?: (id: string) => CloneRow | undefined,
): { repos: ResolvedRepo[]; refused: RepoRefusal[]; notes: string[] } {
  const repos: ResolvedRepo[] = [];
  const refused: RepoRefusal[] = [];
  const notes: string[] = [];
  const full = { reposDir: join(paths.home, "repos"), worktreesDir: join(paths.home, "worktrees"), ...paths };
  for (const entry of raw.repos) {
    try {
      const r = resolveRepo(entry, full);
      // An imported folder (workspace.md §3): still the very folder the owner approved, not one swapped in.
      // Once its `remote` is moved to the code host there is no folder left to check.
      if (entry.remoteInode !== undefined && r.remote !== undefined && isLocalRemote(r.remote)) {
        const now = folderInode(r.remote);
        if (now !== entry.remoteInode)
          throw new Error(
            now === undefined
              ? `its imported folder ${r.remote} is gone or isn't a plain folder any more`
              : `its imported folder ${r.remote} was replaced since you approved it (device and inode differ)`,
          );
      }
      if (r.clone) {
        const row = clone?.(r.id);
        const same = row !== undefined && row.remote === r.remote;
        const ready = same && row.state === "ready" && isGitDir(r.clone.path);
        r.clone = {
          path: r.clone.path,
          state: same ? row.state : row === undefined ? undefined : "waiting",
          ...(same && row.waitReason ? { detail: row.waitReason } : {}),
          ...(same && row.lastFetchOkAt ? { lastFetchOkAt: row.lastFetchOkAt } : {}),
        };
        if (ready) r.gitDir = r.clone.path;
        if (row?.formerGitDir) r.formerGitDir = row.formerGitDir;
        if (entry.worktreeDir !== undefined)
          notes.push(
            `${r.id}: \`worktreeDir\` is ignored with \`remote\`: its coding trees go under ${r.worktreeDir}/.`,
          );
      } else if (entry.worktreeDir !== undefined && r.allow === "read")
        // A legacy read-only entry has no coding trees: nothing reads its `worktreeDir`.
        notes.push(
          `${r.id}: \`worktreeDir\` is no longer used (a read-only entry has no coding trees); remove it.`,
        );
      repos.push(r);
    } catch (err) {
      refused.push({ repo: entry.id, reason: (err as Error).message });
    }
  }
  const out = repos.map((r) => {
    if (r.allow !== "code") return r;
    if (r.clone === undefined) {
      // A legacy entry (no remote): reads go to the owner's checkout; coding needs FUSHI's own clone.
      const why = legacyCodeCheck(r, repos, paths.home, home);
      refused.push({ repo: r.id, reason: why ?? "coding needs FUSHI's own clone" });
      if (why === undefined) {
        const url = r.legacyGitDir ? originUrlOf(r.legacyGitDir) : undefined;
        notes.push(
          `${r.id} still reads your checkout. Add \`remote: ${url ?? "<your checkout's origin URL>"}\`${url ? " (your checkout's origin)" : ""} and rename \`gitDir: ${r.legacyGitDir ?? ""}\` to \`checkout: ${r.checkout ?? ""}\` to move it to FUSHI's own clone.`,
        );
      }
      return { ...r, allow: "read" as const, ...(why === undefined ? { legacyCode: true } : {}) };
    }
    if (isLocalRemote(r.remote)) {
      // A push to a folder runs `git-receive-pack` in that repo, with its hooks and config, outside the
      // sandbox: coding needs the code host the folder came from.
      refused.push({ repo: r.id, reason: LOCAL_REMOTE_READ });
      const url = r.remote ? originUrlOf(r.remote) : undefined;
      const host =
        url !== undefined && !isLocalRemote(url) && remoteProblem(url) === undefined ? url : undefined;
      notes.push(
        `${r.id}: set \`remote:\` to its code host (its origin, ${host ? `\`${host}\`` : "e.g. `git@…`"}), then coding is allowed.`,
      );
      return { ...r, allow: "read" as const };
    }
    if (r.clone.state !== "ready" || r.gitDir !== r.clone.path) {
      refused.push({ repo: r.id, reason: "its clone isn't ready yet" });
      return { ...r, allow: "read" as const };
    }
    const why = codeCheck(r, repos, paths.home, home);
    if (why === undefined) return r;
    refused.push({ repo: r.id, reason: why });
    return { ...r, allow: "read" as const };
  });
  return { repos: out, refused, notes };
}

/**
 * `<dev>:<ino>` of a real folder at exactly `p` (no symlink anywhere on the way), or undefined. An imported
 * repo's `remoteInode` is compared with it at each load.
 */
export function folderInode(p: string): string | undefined {
  try {
    if (realpathSync(p) !== resolve(p)) return undefined;
    const st = lstatSync(p);
    return st.isDirectory() ? `${st.dev}:${st.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** Why a `code` entry with a ready clone can't have coding sessions, or undefined. Files only. */
export function codeCheck(
  r: ResolvedRepo,
  all: readonly ResolvedRepo[],
  runtimeHome: string,
  home: string,
): string | undefined {
  if (!isGitDir(r.gitDir)) return `${r.gitDir} isn't a git dir`;
  if (!branchResolves(r.gitDir, r.defaultBranch))
    return `its default branch ${r.defaultBranch} isn't in ${r.gitDir}`;
  return writableCheck(r, all, runtimeHome, home);
}

/**
 * T12's checks of a legacy entry (its open coding sessions in the owner's checkout finish there, Q5): the
 * `.git` is a git dir, the default branch resolves, the worktree folder is outside the checkout or ignored
 * there, the writable paths are safe.
 */
function legacyCodeCheck(
  r: ResolvedRepo,
  all: readonly ResolvedRepo[],
  runtimeHome: string,
  home: string,
): string | undefined {
  if (!isGitDir(r.gitDir)) return `${r.gitDir} isn't a git dir`;
  if (!branchResolves(r.gitDir, r.defaultBranch))
    return `its default branch ${r.defaultBranch} isn't in ${r.gitDir}`;
  const checkout = dirname(r.gitDir);
  if (within(r.worktreeDir, checkout)) {
    if (resolve(r.worktreeDir) === checkout) return "its worktreeDir is the checkout itself";
    if (!ignored(checkout, r.gitDir, relative(checkout, r.worktreeDir))) {
      const rel = relative(checkout, r.worktreeDir).split(sep)[0];
      return `\`${rel}/\` isn't ignored by git there. Add it to \`.gitignore\` or \`.git/info/exclude\``;
    }
  }
  return writableCheck(r, all, runtimeHome, home);
}

function writableCheck(
  r: ResolvedRepo,
  all: readonly ResolvedRepo[],
  runtimeHome: string,
  home: string,
): string | undefined {
  const forbidden = [
    home,
    runtimeHome,
    join(home, ".ssh"),
    join(home, ".claude"),
    join(home, "Library", "LaunchAgents"),
  ];
  for (const w of r.writable) {
    if (w === "/" || resolve(w) === resolve(home)) return `writable ${w} is too wide`;
    for (const f of forbidden.slice(1))
      if (within(w, f) || within(f, w)) return `writable ${w} touches ${f}, which no session may write`;
    if (r.checkout && r.clone && (within(w, r.checkout) || within(r.checkout, w)))
      return `writable ${w} touches your checkout, which coding sessions never write`;
    for (const other of all) {
      if (other.id === r.id) continue;
      const oc = other.checkout ?? dirname(other.gitDir);
      if (within(w, oc) || within(oc, w)) return `writable ${w} touches repo ${other.id}`;
    }
  }
  return readableCheck(r, all, runtimeHome, home);
}

/**
 * The `readable` paths (safeguards §2.3): each re-opens a folder of the owner's home to the repo's coding
 * sessions, so none may be the home, hold or be inside `~/.ssh`, `~/.claude` or the runtime home, be all of
 * `~/Library` or above it, hold a secret file, or touch the owner's checkout or another repo.
 */
function readableCheck(
  r: ResolvedRepo,
  all: readonly ResolvedRepo[],
  runtimeHome: string,
  home: string,
): string | undefined {
  const closed = [runtimeHome, join(home, ".ssh"), join(home, ".claude")];
  const secrets = secretReadDenies(home);
  for (const p of r.readable ?? []) {
    if (p === "/" || within(home, p)) return `readable ${p} is too wide`;
    if (within(join(home, "Library"), p)) return `readable ${p} holds all of ~/Library`;
    for (const f of closed)
      if (within(p, f) || within(f, p)) return `readable ${p} touches ${f}, which no session reads`;
    const secret = secrets.find((s) => within(s, p) || within(p, s));
    if (secret !== undefined) return `readable ${p} holds ${secret}, a secret file`;
    if (r.checkout && (within(p, r.checkout) || within(r.checkout, p)))
      return `readable ${p} touches your checkout, which coding sessions never read`;
    for (const other of all) {
      if (other.id === r.id) continue;
      const oc = other.checkout ?? dirname(other.gitDir);
      if (within(p, oc) || within(oc, p)) return `readable ${p} touches repo ${other.id}`;
    }
  }
  return undefined;
}

/** The checkout's `origin` URL, read from its `.git/config` as a file (journey h 1). */
export function originUrlOf(gitDir: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(gitDir, "config"), "utf8");
  } catch {
    return undefined;
  }
  let inOrigin = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) inOrigin = /^\[remote\s+"origin"\]$/.test(line);
    else if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(line);
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

function isGitDir(gitDir: string): boolean {
  try {
    return statSync(join(gitDir, "HEAD")).isFile() && statSync(join(gitDir, "objects")).isDirectory();
  } catch {
    return false;
  }
}

/** A local or `origin` branch of that name, loose or packed. */
export function branchResolves(gitDir: string, branch: string): boolean {
  const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  if (refs.some((ref) => existsSync(join(gitDir, ref)))) return true;
  try {
    const packed = readFileSync(join(gitDir, "packed-refs"), "utf8");
    return packed.split("\n").some((l) => refs.some((ref) => l.endsWith(` ${ref}`)));
  } catch {
    return false;
  }
}

/** Whether `rel` (or its first folder) is named by an ignore line of the checkout or of `info/exclude`. */
function ignored(checkout: string, gitDir: string, rel: string): boolean {
  const parts = rel.split(sep);
  const wanted = new Set(parts.map((_, i) => parts.slice(0, i + 1).join("/")));
  for (const f of [join(checkout, ".gitignore"), join(gitDir, "info", "exclude")]) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
      const p = line
        .replace(/\/\*\*?$/, "")
        .replace(/\/$/, "")
        .replace(/^\//, "");
      if (wanted.has(p)) return true;
    }
  }
  return false;
}
