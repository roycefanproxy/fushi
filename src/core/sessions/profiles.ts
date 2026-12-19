// Session profiles as code (T7, design §10, walkthrough §2): the runtime-neutral builders over the profile
// registry (./profile-registry.ts, which holds each profile's definition): its subagents, working folder,
// the sandbox's filesystem lists and model.
// The Agent SDK options built from them live behind the runtime port (src/runtimes/claude/options.ts, T20).
// The guard (./guard.ts) and the sandbox enforce the rest; the profile itself is never in the model's
// context.
import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Paths } from "../config/load.ts";
import { gitWriteDenies } from "../process/git-denies.ts";
import { SSH_PUBLIC, TOKEN_FILES } from "../risk/classify.ts";
import { expandPaths, fsRealPath, type RealPath, realPathOf, type SandboxFilesystem } from "./fspaths.ts";
import {
  credentialsLocked,
  type KeepSpec,
  type ModelTier,
  PROFILE_IDS,
  PROFILES,
  type ProfileDef,
  type ProfileMark,
  profileDef,
  type SessionProfile,
} from "./profile-registry.ts";
import { gitDirsUnder, neverWritable } from "./writescope.ts";

/**
 * fushid's own tools per profile, a view of the registry (`tools.fushi`); manifest tools are added by their
 * `profiles`.
 */
export const FUSHI_TOOLS: Readonly<Record<SessionProfile, readonly string[]>> = Object.fromEntries(
  PROFILE_IDS.map((id) => [id, PROFILES[id].tools.fushi]),
) as Record<SessionProfile, readonly string[]>;

/**
 * A job run's session (T13) has its profile's tools less these, plus `job_result`: it creates no jobs or
 * follow-ups, posts nowhere else, asks the owner nothing, changes no memory or sticker, and suggests or links
 * no topic.
 */
export const JOB_RUN_EXCLUDED: ReadonlySet<string> = new Set([
  // Safeguards §5: a run's turn is fushid's text, with no person's message to research.
  "research",
  "job_draft",
  "workspace_request",
  // Skills, through FUSHI: only on the owner's own message in the DM, which a run's turn never is.
  "skills_list",
  "skills_request",
  // FUSHI's config, through FUSHI: a change only on the owner's own message in the DM.
  "config_request",
  "pack_request",
  "follow_up",
  "follow_up_cancel",
  "post_to_group",
  // Safeguards §2.8: a run's messages are held for the scheduler, which sends only text.
  "send_image",
  "ask_owner",
  "brief",
  "forget",
  "undo",
  "tidy",
  "sticker_update",
  "misrouted",
  // T11: a job run suggests, links, unlinks and relates no topic (it may read them).
  "suggest_topic",
  "suggest_topic_link",
  "topic_link",
  "topic_unlink",
  "topic_relate",
]);

/**
 * The tools a subagent declares: `tools` (omitted: everything its parent has) less `disallowedTools`. The
 * guard holds a subagent's calls to its parent session's tools intersected with these.
 */
export interface SubagentTools {
  tools?: readonly string[];
  disallowedTools?: readonly string[];
}

/** File-changing and nesting tools the read-only built-in subagents don't get. */
const READ_ONLY_AGENT_DENY = ["Agent", "Edit", "Write", "NotebookEdit"];

/**
 * Claude Code's built-in subagents an owner or coding session may start with `Agent` (the type is
 * `general-purpose` when the call names none), with the tools each declares. Any other built-in, a fork, or
 * an agent from a settings source is unknown to the guard, and every call it makes is refused.
 */
export const BUILTIN_AGENTS: Readonly<Record<string, SubagentTools>> = {
  "general-purpose": {},
  Explore: { disallowedTools: READ_ONLY_AGENT_DENY },
  Plan: { disallowedTools: READ_ONLY_AGENT_DENY },
};

/** A subagent a profile defines: what the runtime is told, and the tools the guard holds it to. */
export interface AgentSpec extends SubagentTools {
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
}

/**
 * The subagents a profile defines itself (the runtime is told them): `code-search`, which reads code with
 * the typed code tools, where the registry gives the profile one (`tools.agents.codeSearch`).
 */
export function ownAgents(profile: SessionProfile, codeTools: readonly string[]): Record<string, AgentSpec> {
  if (!profileDef(profile).tools.agents.codeSearch) return {};
  return {
    "code-search": {
      description:
        "Searches and reads code at one commit with the typed code tools, and reports file:line findings.",
      prompt:
        "Search and read code at the commit you are given with the typed code tools. Report findings as file:line with a one-line reason each. Never guess a line you did not read.",
      tools: ["Read", "Grep", "Glob", ...codeTools],
      model: "sonnet",
    },
  };
}

/**
 * The subagents a profile's session may run, by agent type, and the tools each declares: Claude Code's
 * built-ins where the registry allows them (`tools.agents.builtin`), and the profile's own.
 */
export function profileAgents(
  profile: SessionProfile,
  codeTools: readonly string[],
): Record<string, SubagentTools> {
  if (!profileDef(profile).tools.agents.builtin) return {};
  return { ...BUILTIN_AGENTS, ...ownAgents(profile, codeTools) };
}

export const MCP_SERVER = "fushi";
export const mcpName = (tool: string): string => `mcp__${MCP_SERVER}__${tool}`;

/**
 * The runtime's model for each tier (design R12: the profile declares a tier, `model.tier` in the registry,
 * and this maps it), with its fallback and effort. Kept in core until the runtime port declares its own.
 */
export const MODEL_TIERS: Readonly<
  Record<ModelTier, { model: string; fallbackModel?: string; effort: "medium" | "high" }>
> = {
  deep: { model: "opus", fallbackModel: "sonnet", effort: "high" },
  standard: { model: "sonnet", effort: "medium" },
};

/** A profile's model, fallback, effort and turn cap. */
export function profileModel(profile: SessionProfile): {
  model: string;
  fallbackModel?: string;
  effort: "medium" | "high";
  maxTurns: number;
} {
  const m = profileDef(profile).model;
  return { ...MODEL_TIERS[m.tier], maxTurns: m.maxTurns };
}

export interface CodingPlace {
  repoId: string;
  worktree: string;
  /**
   * `clone` (repo-clones.md Q1): the tree is a per-session clone with its own `.git` (inside the tree);
   * `checkout` (a session opened before the move, Q5): a T12 worktree of the owner's `.git`.
   */
  layout: "clone" | "checkout";
  /** Where the tree's objects and refs live: `<tree>/.git`, or the owner's `.git` (checkout layout). */
  gitDir: string;
  /**
   * The owner's own checkout: write-denied (as a whole for a clone-layout tree, which sits outside it).
   * Nothing of it configures the session (skills and packs: `settingSources: []`, the repo's instructions and
   * skills come from git objects at the base commit).
   */
  checkout?: string;
  /**
   * FUSHI's memory for this repo, which every later coding session of the repo reads: a clean session's
   * `autoMemoryDirectory` (`memoryPlace`).
   */
  memoryDir: string;
  /**
   * The session's own held copy of its repo memory (clean writers step 4): a marked session's
   * `autoMemoryDirectory`, seeded from `memoryDir` as each of its processes opens; its changes reach
   * `memoryDir` only on the owner's tap. Absent: a marked session gets no repo memory.
   */
  heldMemoryDir?: string;
  /**
   * Safeguards §2.3: the repo's sessions read the owner's home (`readsHome`, for a toolchain the read
   * restriction can't serve); then each push and MR needs the owner's card. Otherwise a clone-layout tree's
   * session reads only its own places (`codingReads`).
   */
  readsHome?: boolean;
  /** The repo's `readable` paths in the owner's home (a toolchain installed there). */
  readable?: readonly string[];
  /** The registry's `writable` paths for this repo (toolchain caches, T12 G7). */
  writable?: readonly string[];
  /**
   * The other worktrees' admin folders (`<.git>/worktrees/<other>`): write-denied, like the repo's
   * `config`, `hooks/` and `info/` (T12 G4); the session's own admin folder stays writable.
   */
  otherAdmins?: readonly string[];
  /**
   * A checkout-layout tree's own admin folder (`<.git>/worktrees/<self>`, from its `.git` file): writable,
   * but not the files in it that move where git reads (gitDenies).
   */
  ownAdmin?: string;
}

/**
 * The repo memory folder a coding session's process reads and writes (clean writers step 4): FUSHI's repo
 * memory folder while it writes the places its repo's sessions share, else its own held copy (undefined when
 * it has none: then no repo memory).
 */
export function memoryPlace(
  c: Pick<CodingPlace, "memoryDir" | "heldMemoryDir">,
  sandbox: Pick<ProfileDef["sandbox"], "repoShared">,
): string | undefined {
  return sandbox.repoShared === "write" ? c.memoryDir : c.heldMemoryDir;
}

/**
 * What a coding session may never write inside its `.git` (T12 G4, repo-clones.md §2.5): the shared git
 * write-deny list (src/core/process/git-denies.ts `gitWriteDenies`), the one a setup step's profile denies
 * too: the config, `hooks/`, `info/`, `modules/` (submodules' git folders), the files that point git at
 * another repo or add config to it (for a checkout-layout tree also in its own admin folder, and its `.git`
 * file), the other worktrees' admin folders, and for a clone-layout tree the alternates naming FUSHI's
 * clone, so fushid's own git in the tree (status at cleanup, the push) runs nothing the session wrote.
 */
export function gitDenies(
  c: Pick<CodingPlace, "gitDir" | "otherAdmins"> & {
    layout?: CodingPlace["layout"];
    worktree?: string;
    ownAdmin?: string | undefined;
  },
): string[] {
  return gitWriteDenies(c).map((d) => d.path);
}

export interface ProfileInput {
  profile: SessionProfile;
  /**
   * The session's outside-content mark (safeguards §4): it picks the profile's variant (the tainted owner:
   * no network, no grants), so the lists are always built for the session's mark now.
   */
  outside: boolean;
  /**
   * The owner's `sessions.ownerDm.whenMarked: keep` for this session (owner decision 2026-12-13): once
   * marked, the kept owner's lists (its grants and network kept, credentials as it says), not the tainted
   * owner's. Absent: the tainted owner's.
   */
  keep?: KeepSpec;
  paths: Paths;
  /** The session's scratch folder, `sessions/<id>/tmp`. */
  scratch: string;
  /** Group sessions: the empty per-session folder, `sessions/<id>/cwd`. */
  emptyCwd: string;
  coding?: CodingPlace;
  /** The session's `$TMPDIR` (owner sessions may write it, as `/tmp`). */
  tmpdir?: string;
  /**
   * The packs' folders (T14): the install's bundled `packs/` is on the floor like `~/.fushi/packs`, and every
   * loaded pack's `knowledge/` is denied to every session (only fushid reads the docs, Q6).
   */
  packDirs?: { bundled?: string; knowledge: readonly string[] };
  /** Real-path lookup for the sandbox lists (tests); `fs.realpathSync` by default. */
  realpath?: RealPath;
  /**
   * Owner sessions: the folders the owner granted this session write access to (src/core/grants), each
   * with its `.git` folders denied. Ignored for the other profiles.
   */
  grants?: readonly string[];
  /** The `.git` folders inside a granted folder (tests); a bounded walk of the folder by default. */
  gitDirs?: (folder: string) => string[];
  /** The owner's trusted folders (safeguards §4, `sessions.trustedFolders`, expanded): never written. */
  trusted?: readonly string[];
}

/** The mark a profile input carries, as the definition lookup takes it: `outside`, and the owner's `keep`. */
export function markOfInput(i: Pick<ProfileInput, "outside" | "keep">): ProfileMark {
  return { outside: i.outside, ...(i.keep ? { keep: i.keep } : {}) };
}

/** The working folder a profile's session runs in; a resume must use the same one. */
export function profileCwd(i: Pick<ProfileInput, "profile" | "paths" | "emptyCwd" | "coding">): string {
  const cwd = profileDef(i.profile).sandbox.cwd;
  switch (cwd) {
    case "tree":
      if (!i.coding) throw new Error("a coding session needs its worktree");
      return i.coding.worktree;
    case "empty":
      return i.emptyCwd;
    case "persona":
      return i.paths.personaDir;
    default: {
      const _unknown: never = cwd;
      throw new Error(`unknown working folder "${String(_unknown)}"`);
    }
  }
}

/** Paths that are FUSHI itself (the floor): nothing in a session writes them; fushid does. */
export function floorPaths(paths: Paths, profile: SessionProfile, bundledPacks?: string): string[] {
  const p = paths.personaDir;
  const tree = profileDef(profile).sandbox.writes === "tree";
  return [
    ...(bundledPacks ? [bundledPacks] : []),
    paths.secretsDir,
    paths.registryDir,
    paths.runDir,
    paths.claudeConfigDir,
    paths.reposFile,
    `${paths.home}/packs`,
    // Skills and packs: the pinned source snapshots and the lock (only fushid writes them).
    paths.sourcesDir,
    paths.lockFile,
    paths.claudeMd,
    paths.aclFile,
    paths.personaConfigFile,
    paths.memoryDir,
    paths.personaClaudeDir,
    // T17: the eval suite's cases and recordings (only fushid writes them).
    paths.evalsDir,
    // Upgrades: the scan of GitHub and the verified downloads an offline install trusts (only fushid and its
    // prepare write them).
    paths.releasesDir,
    // Repo clones: FUSHI's clones (only fushid writes them), and the coding trees (each coding session writes
    // its own; the folder is off a coding session's list because a deny wins over its tree's allow).
    paths.reposDir,
    // Setup's package caches (only fushid's setup steps write them; sessions may read them).
    paths.cachesDir,
    ...(tree ? [] : [paths.worktreesDir]),
    // A coding session writes its own repo memory; every other session none.
    ...(tree ? [] : [`${p}/repos`]),
  ];
}

/** `p` is inside `dir` (never `dir` itself). */
const under = (p: string, dir: string) => p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The runtime home denied as a whole (repo-clones.md, decided 2026-11-16), but for `keep` (the session's own
 * places): every entry under it except the folders leading to a kept path, plus the floor's own paths, which
 * may not exist yet. The sandbox lets a deny win over an allow, so this is how "all of `~/.fushi` but these"
 * is said. A kept path that holds the whole home (a temp folder above it, in tests) keeps nothing.
 */
export function runtimeHomeFloor(home: string, keep: readonly string[], floor: readonly string[]): string[] {
  const kept = keep.map((k) => resolve(k)).filter((k) => under(k, resolve(home)));
  const out = new Set(allBut(home, kept));
  for (const f of floor) {
    const abs = resolve(f);
    if (!kept.some((k) => k === abs || under(k, abs))) out.add(abs);
  }
  return [...out];
}

/**
 * A folder as deny entries, but for `keep`: the folder itself when it holds no kept path; otherwise every
 * entry in it except the folders leading to a kept path (and the kept paths), as they are now. A deny wins
 * over an allow (the sandbox's lists, the CLI's permission rules), so this is how "all of it but these" is
 * said. A folder that can't be listed adds nothing; one more than 12 levels down is denied whole.
 */
export function allBut(root: string, keep: readonly string[]): string[] {
  const kept = keep.map((k) => resolve(k)).filter((k) => under(k, resolve(root)));
  const out = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (kept.includes(dir)) return;
    if (!kept.some((k) => under(k, dir)) || depth > 12) {
      out.add(dir);
      return;
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const n of names) walk(join(dir, n), depth + 1);
  };
  walk(resolve(root), 0);
  return [...out];
}

/**
 * Where a coding session's file tools may never edit in the owner's checkout (design §10): all of it, but
 * for the session's own tree when the tree is inside it (a checkout-layout tree in an ignored folder of the
 * checkout, T12's `worktreeDir`). The CLI's deny rules win over its allow rules and over the guard's answer,
 * whatever their specificity, so a deny of the whole checkout refused every edit in such a tree. Instead
 * each entry beside the path down to the tree is denied: the checkout's other top-level entries (its `.git`
 * among them, so the file tools never edit it while its git commands write it through the sandbox) and, at
 * each folder below, the tree's siblings (the other sessions' trees). The list is the checkout as the
 * session's process opens; an entry made later in it has no rule, and the guard's file scope refuses a
 * write there (it is outside `allowWrite`).
 */
export function checkoutEditDenies(
  c: Pick<CodingPlace, "worktree" | "checkout">,
  real: RealPath = fsRealPath,
): string[] {
  if (!c.checkout) return [];
  const [checkout, tree] = [resolve(c.checkout), resolve(c.worktree)];
  // A tree inside the checkout only by their real paths (one of them configured through a link).
  const [rc, rt] = [realPathOf(checkout, real), realPathOf(tree, real)];
  return !under(tree, checkout) && under(rt, rc) ? allBut(rc, [rt]) : allBut(checkout, [tree]);
}

export type FilesystemInput = Pick<
  ProfileInput,
  | "profile"
  | "outside"
  | "keep"
  | "paths"
  | "scratch"
  | "coding"
  | "tmpdir"
  | "realpath"
  | "packDirs"
  | "grants"
  | "gitDirs"
  | "trusted"
>;

/**
 * The sandbox's filesystem lists of a session, each entry as configured and as its real path (./fspaths.ts).
 * The same lists make the file tools' permission rules and the guard's file scope, so a file tool can write
 * exactly where a Bash command can.
 */
export function sandboxFilesystem(i: FilesystemInput, home: string): SandboxFilesystem {
  const d = profileDef(i.profile, markOfInput(i)).sandbox;
  const reads = restrictedReads(d.reads, i, home);
  const allow = writable(i, home);
  const own = allow;
  const grants = d.grants ? (i.grants ?? []) : [];
  const c = d.cwd === "tree" ? i.coding : undefined;
  // A clone-layout tree sits outside the owner's checkout, so the whole checkout is denied to it, for
  // writes and reads (unless the checkout holds one of the session's own places): fushid's setup step
  // prepares the tree, so nothing in it needs the checkout.
  const checkout =
    c?.layout === "clone" &&
    c.checkout &&
    !allow.some((p) => resolve(p).startsWith(`${resolve(c.checkout as string)}/`))
      ? [c.checkout]
      : [];
  // The secrets row, enforced: a profile that locks the credentials denies reading them. Every coding session
  // (owner decisions 2026-11-17 and 2026-12-09: a clone-layout tree gets no path-based risk checks,
  // src/core/risk/classify.ts `sandboxFiles`, and a checkout-layout tree reads the owner's home), the
  // tainted owner (owner decision 2026-12-05), and the kept owner unless the owner opened them
  // (`sessions.ownerDm.credentialsWhenMarked: open`, owner decision 2026-12-13).
  const secrets = credentialsLocked(d) ? secretReadDenies(home) : [];
  return {
    allowWrite: expandPaths(allow, i.realpath),
    denyWrite: expandPaths(
      [
        ...runtimeHomeFloor(i.paths.home, own, floorPaths(i.paths, i.profile, i.packDirs?.bundled)),
        // Never writable, for any session (./writescope.ts): what is written there runs later as the owner.
        ...neverWritable(home).map((n) => n.path),
        // T16 Q3: the `fushi` shim the owner runs; a session that rewrote it would run as the owner.
        `${home}/.local/bin/fushi`,
        // A granted folder's git folders: their hooks and config would run as the owner.
        ...grants.flatMap((g) => (i.gitDirs ?? gitDirsUnder)(g)),
        ...(c ? gitDenies(c) : []),
        // Clean writers step 4: a marked coding session never writes what later sessions of its repo read,
        // whatever else its lists allow (a deny wins).
        ...(c && d.repoShared === "read" ? [c.memoryDir, ...(c.writable ?? [])] : []),
        ...checkout,
        // Safeguards §4: the owner's trusted folders. What a session wrote there would read as trusted.
        ...(i.trusted ?? []),
      ],
      i.realpath,
    ),
    denyRead: expandPaths(
      [
        i.paths.secretsDir,
        i.paths.runDir,
        ...(i.packDirs?.knowledge ?? []),
        ...checkout,
        ...secrets,
        // Safeguards §4: FUSHI's own records are no session's to read: the registry (the audit log is in it)
        // and its backups, fushid's logs, the eval suite's recordings and cases (raw tool output, other
        // chats' messages), and FUSHI's Claude config folder with every session's transcript. The CLI itself
        // runs outside the sandbox, and its sandboxed shell needs none of it (the `[mac]` probes); a session's
        // own tool results, which the CLI may point it to, stay readable to its file tools (the guard's scope).
        i.paths.registryDir,
        i.paths.backupsDir,
        i.paths.logsDir,
        i.paths.evalsDir,
        i.paths.claudeConfigDir,
        ...(reads?.deny ?? []),
      ],
      i.realpath,
    ),
    allowRead: expandPaths(reads?.allow ?? [], i.realpath),
  };
}

/**
 * The reads a profile's sandbox restricts: none for `home`, its own places for `ownPlaces` (where its tree
 * allows it); a value this doesn't know is refused.
 */
function restrictedReads(
  reads: ProfileDef["sandbox"]["reads"],
  i: FilesystemInput,
  home: string,
): { deny: string[]; allow: string[] } | undefined {
  switch (reads) {
    case "home":
      return undefined;
    case "ownPlaces":
      return i.coding ? codingReads(i, home) : undefined;
    default: {
      const _unknown: never = reads;
      throw new Error(`unknown read scope "${String(_unknown)}"`);
    }
  }
}

/**
 * The shared places a restricted coding session may not read besides the owner's home (safeguards §2.3):
 * other volumes, the shared user folder, and the per-user temp and cache folders under `/var/folders`
 * (other apps' temp files and caches); the shared `/tmp` too, when the CLI's files fit in the session's own
 * folder (`codingCliTmp`). The xcrun shims in `/usr/bin` read their cache in `/var/folders`, so the
 * session's PATH gets the real developer tools before `/usr/bin` (src/core/process/devtools.ts).
 */
export const CODING_READ_DENY = ["/Volumes", "/Users/Shared", "/var/folders"] as const;

/**
 * The CLI's sandboxed shell keeps a file per command (its cwd) in `<CLAUDE_CODE_TMPDIR>/claude-<uid>`, but
 * only while that path is at most this many bytes; past it, the CLI falls back to the shared
 * `/tmp/claude-<uid>` (a Unix socket's limit). That folder holds every Claude Code session's temp files,
 * the owner's own included, so a restricted coding session may not read it.
 */
export const CLI_TMP_MAX_BYTES = 44;

/**
 * An owner or restricted coding session's `CLAUDE_CODE_TMPDIR` (safeguards §2.3, §3): its own shell
 * `$TMPDIR`, when the CLI's per-uid folder in it is short enough to be used. Then the CLI's per-command
 * files stay in the session's own folder, and the CLI doesn't make the shared `/tmp/claude-<uid>` writable
 * to the session's commands (the `[mac]` probe of 2026-11-19); a restricted coding session also has the
 * shared `/tmp` read-denied. Undefined: it would fall back to `/tmp/claude-<uid>` (a long uid, or a runtime
 * home outside `~/.fushi`), so the session keeps the scratch folder as before, and `/tmp` stays readable.
 */
/** A session's `CLAUDE_CODE_TMPDIR`: `codingCliTmp` for an owner or restricted coding session, else its scratch. */
export function cliTmpRootOf(
  i: Pick<FilesystemInput, "profile" | "paths" | "scratch" | "coding" | "packDirs">,
  home: string,
): string {
  const d = profileDef(i.profile).sandbox;
  // A profile that reads only its own places keeps the CLI's files in its own folder only while it does.
  const own = d.cliTmp === "own" && (d.reads !== "ownPlaces" || codingReads(i, home) !== undefined);
  return (own ? codingCliTmp(i) : undefined) ?? i.scratch;
}

export function codingCliTmp(
  i: Pick<FilesystemInput, "paths" | "scratch">,
  uid: number = process.getuid?.() ?? 0,
): string | undefined {
  const dir = bashTmpdir(i.paths, i.scratch);
  return Buffer.byteLength(join(dir, `claude-${uid}`)) <= CLI_TMP_MAX_BYTES ? dir : undefined;
}

/**
 * A coding session's reads (safeguards §2.3): a clone-layout tree of a repo not marked `readsHome` reads
 * only its own places. The sandbox denies reading the owner's home and the shared places, and re-allows
 * (`allowRead`, which wins over a wider `denyRead`; a narrower deny inside it, such as FUSHI's secrets,
 * still wins) its tree, FUSHI's clone of the repo, its scratch and shell `$TMPDIR`, its repo memory, the
 * repo's `writable` and `readable` paths, FUSHI's setup caches and its skill and pack snapshots (whose
 * knowledge folders stay denied). Undefined: the session reads as before (a checkout-layout tree, or
 * `readsHome`).
 */
export function codingReads(
  i: Pick<FilesystemInput, "paths" | "scratch" | "coding" | "packDirs"> &
    Partial<Pick<FilesystemInput, "profile" | "outside" | "keep">>,
  home: string,
): { deny: string[]; allow: string[] } | undefined {
  const c = i.coding;
  if (c?.layout !== "clone" || c.readsHome === true) return undefined;
  return {
    // `/private/tmp`, never the `/tmp` link itself: denying the link breaks every path spelled `/tmp/…`,
    // the session's own `$TMPDIR` and the CLI's files in it included (the `[mac]` probe, 2026-11-19).
    deny: [home, ...CODING_READ_DENY, ...(codingCliTmp(i) !== undefined ? ["/private/tmp"] : [])],
    allow: [
      c.worktree,
      join(i.paths.reposDir, c.repoId),
      i.scratch,
      bashTmpdir(i.paths, i.scratch),
      // Its repo memory, and once it is marked its held copy too (clean writers step 4: reading either is
      // harmless; which one it writes is `writable`'s).
      c.memoryDir,
      ...(c.heldMemoryDir !== undefined &&
      i.profile !== undefined &&
      profileDef(i.profile, markOfInput({ outside: i.outside ?? false, ...(i.keep ? { keep: i.keep } : {}) }))
        .sandbox.repoShared === "read"
        ? [c.heldMemoryDir]
        : []),
      ...(c.writable ?? []),
      ...(c.readable ?? []),
      i.paths.cachesDir,
      i.paths.sourcesDir,
      `${i.paths.home}/packs`,
      ...(i.packDirs?.bundled ? [i.packDirs.bundled] : []),
    ],
  };
}

/** Private key files a `~/.ssh` may hold before any is listed (`ssh-keygen`'s default names). */
const SSH_KEY_NAMES = [
  "id_rsa",
  "id_ecdsa",
  "id_ecdsa_sk",
  "id_ed25519",
  "id_ed25519_sk",
  "id_dsa",
  "id_xmss",
];

/**
 * The secrets row's paths (src/core/risk/classify.ts `secretKind`) as a read-deny list: SSH private keys
 * (every entry of `~/.ssh` but the public ones: `.pub` files, `known_hosts`, `config`, `authorized_keys`,
 * plus the default key names before they exist), Kerberos ticket caches in `/tmp` and the system keytab,
 * the Keychains, and the token files. FUSHI's own secrets are on every session's list already. Named files
 * only: the classifier's name guesses (`*token*`, `*.pem` anywhere) have no path to deny.
 */
export function secretReadDenies(home: string, tmp = "/tmp"): string[] {
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const ssh = join(home, ".ssh");
  const keys = [...new Set([...SSH_KEY_NAMES, ...list(ssh)])]
    .filter((n) => !SSH_PUBLIC.has(n) && !n.endsWith(".pub"))
    .map((n) => join(ssh, n));
  const caches = list(tmp)
    .filter((n) => /^krb5cc/.test(n))
    .map((n) => join(tmp, n));
  return [
    ...keys,
    ...caches,
    "/etc/krb5.keytab",
    join(home, "Library", "Keychains"),
    "/Library/Keychains",
    ...TOKEN_FILES.map((f) => join(home, f)),
  ];
}

/**
 * The `$TMPDIR` a session's shell commands see: a folder of its own under `paths.shellTmpDir`, named by its
 * session ID (its scratch folder's parent, `sessions/<id>/tmp`). The CLI's sandbox sets every Bash call's
 * `$TMPDIR` to one shared `/tmp/claude-<uid>` whatever its environment says (probe 2026-11-17), so the
 * guard sets this one at the start of each command (guard.ts `withTmpdir`); the sandbox lets the session
 * write it and make Unix sockets there only, and the risk check counts it as the session's own place.
 * Short on purpose: a socket path over 103 bytes fails (a session's tests make them here).
 */
export function bashTmpdir(paths: Pick<Paths, "shellTmpDir">, scratch: string): string {
  const id = basename(dirname(scratch))
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 16);
  return join(paths.shellTmpDir, id || "session");
}

/**
 * Where a session may write, before expansion. Owner (2026-11-18): its own places only and the folders the
 * owner granted it, never the whole home folder (it reads outside content: what it wrote could run later
 * as the owner). Its own places are what the risk check calls its workspace: its scratch folder and its
 * shell `$TMPDIR` (its own folder under the shell temp root, not the root: the other sessions' are there).
 * Safeguards §3 (2026-11-19): no shared temp folder, neither `/tmp` nor the process's `$TMPDIR` (the
 * owner's own per-user temp folder, which every program of theirs reads): a session's only temp folder is
 * its own, which its commands get as `$TMPDIR`. Coding: its own places. Group: nothing.
 */
function writable(i: FilesystemInput, _home: string): string[] {
  const d = profileDef(i.profile, markOfInput(i)).sandbox;
  const w = d.writes;
  switch (w) {
    case "none":
      return [];
    case "own":
      return [i.scratch, bashTmpdir(i.paths, i.scratch), ...(d.grants ? (i.grants ?? []) : [])];
    case "tree": {
      const c = i.coding;
      if (!c) return [];
      // A clone-layout tree holds its own `.git`; a checkout-layout worktree writes the owner's `.git` (T12).
      const git = c.layout === "checkout" ? [c.gitDir] : [];
      // A marked coding session (clean writers step 4) writes its held memory copy, and neither FUSHI's
      // repo memory folder nor the repo's `writable` folders: later sessions read those.
      const memory = memoryPlace(c, d);
      return [
        c.worktree,
        ...git,
        i.scratch,
        bashTmpdir(i.paths, i.scratch),
        ...(memory !== undefined ? [memory] : []),
        ...(d.repoShared === "write" ? (c.writable ?? []) : []),
      ];
    }
    default: {
      // A value this doesn't know writes nowhere.
      const _unknown: never = w;
      return [];
    }
  }
}
