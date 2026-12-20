// The session profile registry (genericity design PR 12, safeguards §2): one definition per profile, and
// the only place a profile's shape is decided. Every module that treats profiles differently reads a field
// of the definition here instead of naming a profile: the tools and subagents, the sandbox, the approval
// mode, the instructions, memory and skills, the model tier, the reply rules, the Rule of Two leg and its
// outflows, what data it may read, and which keys of the files people write it reads. Adding a profile is
// one definition here plus its tests (test/profile-registry.test.ts).
//
// A static map, internal to fushid: no loading, no versions and no registration API (design §4.2, revision
// 2). The ids are the registry's `sessions.profile` values, which a `CHECK` pins
// (src/core/registry/migrations.ts, the sessions table): a new id needs its own migration first, a table
// rebuild, and the registry test fails until the two agree.
//
// A profile may have variants (safeguards §4 "What taint changes", step 4): the tainted owner is the owner
// profile once its session read outside content, picked by (profile, mark) and never a profile of its own.
// It keeps `id: "owner"` (the sessions row's profile never changes: the `sessions_profile_fixed` trigger),
// and it may change only what `VariantSpec` names: narrower built-ins, network, folder grants, credentials
// and environment. Everything else, the Rule of Two's outflows included, is the profile's own by type
// (`ProfileBase`). `profileDef` without the session's mark gives only those shared fields, so a caller that
// forgets the mark can't read the clean, wider tools, sandbox or environment. The owner's DM has a second
// marked variant, the kept owner (owner decision 2026-12-13, `sessions.ownerDm.whenMarked: keep`): the mark
// carries the owner's choice (`ProfileMark.keep`), and a mark without it picks the tainted owner (the
// narrower one), so a caller that forgets it fails closed. The coding profile has a tainted variant too (clean
// writers step 4): the marked coding session, whose repo memory is held for the owner's approval.
//
// No runtime imports, so the DB types, the manifest schema, the knowledge library and the prompt read it
// without an import cycle.
import type { ProfileName } from "../manifests/schema.ts";

/** The profiles, in the order the `sessions.profile` CHECK lists them. */
export const PROFILE_IDS = ["owner", "group", "coding"] as const;
export type SessionProfile = (typeof PROFILE_IDS)[number];

/**
 * A model tier (design R12): `deep` for the owner's and coding work, `standard` for groups. The runtime's
 * model for each tier is `MODEL_TIERS` in ./profiles.ts.
 */
export type ModelTier = "deep" | "standard";

/** The prompt rules a profile's sessions get (src/core/sessions/prompt.ts holds the text). */
export type PromptRules = "owner" | "group" | "coding";

export interface ProfileDef {
  readonly id: SessionProfile;
  /**
   * What the session is: a chat's conversation, or a coding session (one approved brief's work in its own
   * repo tree: its tree's place, its card's repo and brief lines, the coding hooks at close).
   */
  readonly kind: "chat" | "coding";

  // ---- Who it serves (design §1.1) ----

  /**
   * Whose session it is: `owner`, the owner's own (T0: the owner's DM, and the coding work the owner
   * approved); `members`, a chat's members, any of whom may ask (the asker is then the message's sender).
   */
  readonly audience: "owner" | "members";
  /**
   * The chat it answers in: the owner's DM, a group, or `none` (a coding session works from its brief; its
   * replies go to the owner's DM). A message's own chat kind wins where one is known.
   */
  readonly chat: "dm" | "group" | "none";
  /** How the owner reads a session in a line: `our DM`, `coding "split the router"`, `a group thread "…"`. */
  readonly place: (label: string | undefined) => string;

  // ---- Tools ----

  readonly tools: {
    /** The runtime's built-in tools: an explicit list, so a new built-in waits for review. */
    readonly builtin: readonly string[];
    /** fushid's own tools (manifest tools are added by their `profiles`, `keys.manifest`). */
    readonly fushi: readonly string[];
    /**
     * Subagents: Claude Code's built-ins it may start with `Agent` (./profiles.ts `BUILTIN_AGENTS`), and
     * the `code-search` subagent, which reads code with the typed code tools.
     */
    readonly agents: { readonly builtin: boolean; readonly codeSearch: boolean };
  };
  /**
   * The runtime's own permission rules: deny these tools outright (a profile whose runtime never asks), or
   * deny the file tools outside the session's file scope (./fspaths.ts `fileToolRules`).
   */
  readonly permissionRules: { readonly denyTools: readonly string[] } | "fileScope";
  /**
   * How a call may wait for the owner: `ask`, the runtime may ask and fushid holds the call for the owner's
   * tap (the guard's backstop answers the runtime); `never`, the runtime never asks (its fushid tools are
   * pre-allowed, the backstop denies, and no call waits for a tap: a request beyond the profile is a card
   * instead, `ask_owner`).
   */
  readonly approvals: "ask" | "never";
  /**
   * Whether only a runtime that holds a call for the owner's approval may run it (src/core/runtime/gate.ts);
   * false: a `deny_and_resend` runtime may.
   */
  readonly needsHold: boolean;

  // ---- Sandbox (safeguards §2, §3) ----

  readonly sandbox: {
    /** Its working folder: the persona folder, an empty folder of its own, or its repo tree. */
    readonly cwd: "persona" | "empty" | "tree";
    /**
     * Where it writes: nowhere, its own places (its scratch folder and shell `$TMPDIR`), or its tree with
     * its git folder, its repo memory and the repo's `writable` paths besides its own places.
     */
    readonly writes: "none" | "own" | "tree";
    /** It takes the folders the owner grants it (src/core/grants). */
    readonly grants: boolean;
    /**
     * What it reads: the owner's home less the floor, or only its own places where its tree allows it (a
     * clone-layout tree of a repo not marked `readsHome`, ./profiles.ts `codingReads`).
     */
    readonly reads: "home" | "ownPlaces";
    /** Its sandbox's network: none, or the network floor's private hosts (and its denied ones). */
    readonly network: "none" | "floor";
    /** Unix sockets in its own shell `$TMPDIR` (its tests' local servers). */
    readonly unixSockets: boolean;
    /**
     * The CLI's per-command files: in its own shell `$TMPDIR` when that is short enough
     * (./profiles.ts `codingCliTmp`; for a profile that reads only its own places, only while it does), or
     * in its scratch folder.
     */
    readonly cliTmp: "own" | "scratch";
    /** The `$TMPDIR` its process gets: fushid's own, or its scratch folder (T12 G7). */
    readonly tmpdir: "process" | "scratch";
    /**
     * The owner's credentials, the secrets row's paths (./profiles.ts `secretReadDenies`: the Keychains, SSH
     * private keys, Kerberos caches and keytab, token files): `readable` as its reads allow, or `locked`,
     * denied to its shell and file tools whatever its reads.
     */
    readonly credentials: "readable" | "locked";
    /**
     * The places every coding session of its repo shares, which later sessions read: FUSHI's repo memory
     * folder and the repo's `writable` folders (clean writers step 4, owner decision 2026-12-19). `write`: it
     * writes them, as a clean coding session does (a profile that writes no tree has none). `read`: they are
     * read-only to it, and its repo memory goes to a held copy of its own, which later sessions read only once
     * the owner approves each change on a card (a marked coding session).
     */
    readonly repoShared: "write" | "read";
  };
  /**
   * Its process environment (src/runtimes/claude/env.ts, src/core/process/shellenv.ts): fushid's basics,
   * the owner's environment less secrets, the same less the credential-named variables the owner passes on
   * purpose too (`sessions.env.pass`: the kept owner whose credentials are locked), or an allowlist with the
   * developer toolchains' names.
   */
  readonly env: "basic" | "ownerMinusSecrets" | "ownerMinusCredentials" | "developer";

  // ---- Instructions, memory, skills and prompt ----

  /**
   * Its instructions: the persona folder's (the runtime loads its CLAUDE.md and skills folder), the
   * persona's voice seed only (fushid puts it in the prompt), or the repo's at the base commit.
   */
  readonly instructions: "persona" | "voiceSeed" | "repo";
  /**
   * Its memory: the persona's (its `style` entries are in the prompt; owner sessions also have the memory
   * tools), or the repo's memory folder, the runtime's own auto memory.
   */
  readonly memory: "persona" | "repo";
  /**
   * Its skills: none, the packs' and the pinned sources' (the persona's skills folder shows as commands),
   * or the repo's own snapshot at the base commit and the pinned sources'.
   */
  readonly skills: "none" | "packs" | "repo";
  /** Its system prompt: fushid's own text (`custom`), or appended to the runtime's own, and its rules. */
  readonly prompt: { readonly base: "custom" | "runtime"; readonly rules: PromptRules };
  /** The context dial when nothing raises it (an alert episode or an oncall group: serious). */
  readonly dial: "relaxed" | "light";
  /**
   * When a turn goes in as client-composed (no `@path` expansion, no slash commands): always, never, or when
   * a message holds outside content (not the owner's own typed words).
   */
  readonly clientComposed: "always" | "never" | "outside";

  // ---- Model and turns ----

  readonly model: {
    readonly tier: ModelTier;
    /** The model's turns per turn of the session. */
    readonly maxTurns: number;
    /** Wall clock per turn, then `interrupt()` and "stopped: time limit". */
    readonly turnLimitMs: number;
  };
  /**
   * Its turns are coding work: counted against `sessions.maxCodingTurns`, held by the disk guard's hold
   * (running ones interrupted) and by an upgrade's start hold.
   */
  readonly codingTurns: boolean;

  // ---- Replies and the Rule of Two (safeguards §2.1) ----

  /**
   * Its replies: `compact` (a group: few messages, checked first, past the limit refused), `conversational`
   * (the owner's DM: past the limit held until the turn ends), `progress` (the owner's DM from a coding
   * session: a fixed few, each one notifies).
   */
  readonly replies: "compact" | "conversational" | "progress";
  readonly ruleOfTwo: {
    /**
     * The leg it is built without: `privateData` (its outflows go with no card), or `untrustedContent`
     * (it holds private data, so once it reads outside content its outflows are refused: ./ruleoftwo.ts).
     */
    readonly without: "privateData" | "untrustedContent";
    /** Its channels out: each one a tool it has (the registry test checks). */
    readonly outflows: readonly string[];
  };

  /**
   * The quarantined researcher (safeguards §5): what its `research` call may send to the web. `none`: no
   * `research` tool. `messages`: only people's messages in its own chat, by their IDs (fushid reads their
   * text). `messagesOrQuestion`: those, and questions it wrote (`question`, `questions`): run at once
   * while the session is clean; once it is marked they are one of its outflows, and go on one approval card
   * in the owner's DM (§2.5, `writtenQuestions`).
   */
  readonly research: "none" | "messages" | "messagesOrQuestion";

  // ---- Data it reads ----

  /** Knowledge docs: all of them, those its chat's audience may see, or none. */
  readonly knowledge: "all" | "audience" | "none";
  /**
   * What fushid's own text tells it about what it reads: a restricted doc's audience (in the doc's header),
   * and the `code_read` call that reads a service's agent notes (in the service notes). The owner's.
   */
  readonly shows: { readonly docAudiences: boolean; readonly codeReadHints: boolean };
  /**
   * The registered repos it sees (the `workspace` view, `workspace_fetch`, code tools' repos): all, its
   * own repo, or those open to groups (`groupRead`). Code tools: every repo but for `groupRead`.
   */
  readonly repos: "all" | "own" | "groupRead";
  /** A manifest tool of data class `user-level`: allowed, or only while its chat allows user-level data. */
  readonly userLevel: "allowed" | "perChat";
  readonly topics: {
    /** What it reads of topics: none, its own topic's group-safe entries, or any topic by its ID. */
    readonly read: "none" | "ownGroupSafe" | "any";
    /** The class its entries take: group-safe (its chat reads them) or owner-only. */
    readonly writes: "groupSafe" | "ownerOnly";
    /** The entry kinds it adds: all (fact, decision, status, note), or facts and notes. */
    readonly kinds: "all" | "factsAndNotes";
    /** It may make an entry group-safe on the owner's own message in the DM (and the DM line reports it). */
    readonly promote: boolean;
  };

  // ---- The keys it reads in files people write ----

  /**
   * Files people write keep their own vocabulary, so a profile names the key it reads in each: the tool
   * manifests' `profiles` value whose tools it gets, the skills lock's kind (`coding` reads
   * `coding/<repo>`), and the persona config's `sessions.followUps`, `followUpCap` and
   * `bashTimeoutSeconds` (none: it has no Bash).
   */
  readonly keys: {
    readonly manifest: ProfileName;
    readonly lock: "owner" | "group" | "coding";
    readonly followUps: "owner" | "group" | "coding";
    readonly followUpCap: "dm" | "group";
    readonly bashTimeout?: "owner" | "coding";
  };
}

const OWNER_BUILTINS: readonly string[] = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Skill",
  "TodoWrite",
  "ToolSearch",
  "LSP",
];

const OWNER: ProfileDef = {
  id: "owner",
  kind: "chat",
  audience: "owner",
  chat: "dm",
  place: () => "our DM",
  tools: {
    builtin: OWNER_BUILTINS,
    fushi: [
      "reply",
      "post_to_group",
      // 2026-12-14: the groups FUSHI is in, from its own records (`post_to_group` names one of them).
      "groups_list",
      "remember",
      "recall",
      "forget",
      "undo",
      "tidy",
      "session_note",
      "misrouted",
      "chat_history",
      "view_image",
      // Safeguards §2.8: an image the session made, into this DM only (re-encoded by fushid).
      "send_image",
      "person_info",
      "knowledge_search",
      "knowledge_read",
      "service_lookup",
      "sticker_update",
      // Topics (T11): read, add and suggest; link, unlink and relate only on the owner's own words.
      "topic_read",
      "topic_add",
      "suggest_topic",
      "topics_list",
      "topic_link",
      "topic_unlink",
      "topic_relate",
      "job_draft",
      "follow_up",
      "follow_up_cancel",
      // T12 G1: a coding brief from the owner's DM gets the same card as a group's (one tap starts it).
      "brief",
      // 2026-11-18: an action fushid takes outside the sandbox (`install`), on the owner's words and tap;
      // the workspace's live facts, a fetch of FUSHI's clone, and the repo changes behind a card.
      "workspace_request",
      "workspace",
      "workspace_fetch",
      // 2026-12-02: its skills, read; a change on the owner's words and tap, or a source's update card.
      "skills_list",
      "skills_request",
      // 2026-12-03: its own config.yaml and repos.yaml, read; a change on the owner's words and tap.
      "config_request",
      // 2026-12-03: its packs, from registered sources; an install on the owner's words and tap.
      "pack_request",
      // Safeguards §5: the quarantined researcher, its web for the owner's own words and questions it wrote
      // (once it read outside content, those on the owner's card).
      "research",
    ],
    agents: { builtin: true, codeSearch: true },
  },
  permissionRules: "fileScope",
  approvals: "ask",
  needsHold: true,
  sandbox: {
    cwd: "persona",
    writes: "own",
    grants: true,
    reads: "home",
    network: "floor",
    unixSockets: false,
    cliTmp: "own",
    tmpdir: "process",
    credentials: "readable",
    repoShared: "write",
  },
  env: "ownerMinusSecrets",
  instructions: "persona",
  memory: "persona",
  skills: "packs",
  prompt: { base: "runtime", rules: "owner" },
  dial: "relaxed",
  clientComposed: "outside",
  model: { tier: "deep", maxTurns: 80, turnLimitMs: 20 * 60_000 },
  codingTurns: false,
  replies: "conversational",
  ruleOfTwo: {
    without: "untrustedContent",
    // Safeguards §2.4: a post, a group-safe topic entry, a job for a group, and the web (a URL or a query
    // is text sent out), the researcher's included when the session wrote the questions. Refused once the
    // session read outside content (§2.5), but for written research questions, which go on the owner's card
    // (`writtenQuestions`, ./ruleoftwo.ts).
    outflows: ["post_to_group", "topic_add", "job_draft", "WebFetch", "WebSearch", "research"],
  },
  research: "messagesOrQuestion",
  knowledge: "all",
  shows: { docAudiences: true, codeReadHints: true },
  repos: "all",
  userLevel: "allowed",
  topics: { read: "any", writes: "ownerOnly", kinds: "all", promote: true },
  keys: { manifest: "owner", lock: "owner", followUps: "owner", followUpCap: "dm", bashTimeout: "owner" },
};

const GROUP: ProfileDef = {
  id: "group",
  kind: "chat",
  audience: "members",
  chat: "group",
  place: (label) => (label ? `a group thread ${label}` : "a group thread"),
  tools: {
    builtin: [],
    // `ask_owner` and `brief` (T10): a request beyond the group profile, a coding brief; both become
    // approvals. `chat_history` (T7): earlier messages of the session's own chat (owner and group only;
    // coding sessions work from their brief). `view_image`: one image of that chat by its placeholder's
    // reference, same scope. `who_is` (T18): name, role and team of this group's members from the owner's
    // people notes; never notes. `knowledge_search`, `knowledge_read` (T14): the curated docs a session may
    // see (owner and group only). `service_lookup` (knowledge.md §2.8): where a service lives and its docs,
    // names and paths only. Topics (T11): group sessions read and add group-safe entries and may suggest a
    // topic or a link (cards). `job_draft`, `follow_up`, `follow_up_cancel` (T13): a job (only on the
    // owner's own message: the scheduler checks the turn), a one-off follow-up of this session, and
    // cancelling one.
    fushi: [
      "reply",
      "ask_owner",
      "brief",
      "session_note",
      "misrouted",
      "chat_history",
      "view_image",
      "who_is",
      "knowledge_search",
      "knowledge_read",
      "service_lookup",
      "topic_read",
      "topic_add",
      "suggest_topic",
      "suggest_topic_link",
      "job_draft",
      "follow_up",
      "follow_up_cancel",
      // 2026-11-18: the ids, names and purposes of the repos open to groups (no paths).
      "workspace",
      // Safeguards §5: the quarantined researcher, for the members' own messages only.
      "research",
    ],
    agents: { builtin: false, codeSearch: false },
  },
  // Safeguards §2.2: no files, shell or web, by rule as well as by the empty tool list.
  permissionRules: {
    denyTools: ["Bash", "Read", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent"],
  },
  approvals: "never",
  needsHold: true,
  sandbox: {
    cwd: "empty",
    writes: "none",
    grants: false,
    reads: "home",
    network: "none",
    unixSockets: false,
    cliTmp: "scratch",
    tmpdir: "process",
    credentials: "readable",
    repoShared: "write",
  },
  env: "basic",
  instructions: "voiceSeed",
  memory: "persona",
  skills: "none",
  prompt: { base: "custom", rules: "group" },
  dial: "light",
  clientComposed: "always",
  model: { tier: "standard", maxTurns: 30, turnLimitMs: 5 * 60_000 },
  codingTurns: false,
  replies: "compact",
  ruleOfTwo: {
    without: "privateData",
    // Safeguards §2.2: its own chat, its episode's own topic (group-safe), and its own follow-ups; §5: the
    // members' words it sends to the researcher's web.
    outflows: ["reply", "topic_add", "follow_up", "research"],
  },
  research: "messages",
  knowledge: "audience",
  shows: { docAudiences: false, codeReadHints: false },
  repos: "groupRead",
  userLevel: "perChat",
  topics: { read: "ownGroupSafe", writes: "groupSafe", kinds: "all", promote: false },
  keys: { manifest: "group", lock: "group", followUps: "group", followUpCap: "group" },
};

/** A coding session's built-ins, clean or marked: the owner's but `WebSearch` (its web is its doc hosts). */
const CODING_BUILTINS = OWNER_BUILTINS.filter((t) => t !== "WebSearch");

const CODING: ProfileDef = {
  id: "coding",
  kind: "coding",
  audience: "owner",
  chat: "none",
  place: (label) => `coding ${label ?? "session"}`,
  tools: {
    builtin: CODING_BUILTINS,
    // Coding sessions (T12) write progress to their topic (they never read it), push their branch with
    // `push_branch` (fushid pushes from the tree: the sandbox can't reach the code host), open their MR
    // with `draft_mr` (fushid runs the code-host pack's `change_open_draft` tool, D6; a draft, or ready for
    // review when the session asks, owner decision 2026-12-19) and change it with `update_mr` (its
    // `change_update` tool, on the session's own recorded MR only); `request_setup` asks the owner to run
    // the repo's setup again (a card bound to the dependency files the session changed); `run_checks`,
    // `commit` and `repo_status` run repo checks and local git through fushid so the session stays clean.
    fushi: [
      "reply",
      "session_note",
      "topic_add",
      "run_checks",
      "commit",
      "repo_status",
      "push_branch",
      "draft_mr",
      "update_mr",
      "request_setup",
      // 2026-11-18: its own repo and tree, live; a fetch of its repo's clone.
      "workspace",
      "workspace_fetch",
    ],
    agents: { builtin: true, codeSearch: false },
  },
  permissionRules: "fileScope",
  approvals: "ask",
  needsHold: false,
  sandbox: {
    cwd: "tree",
    writes: "tree",
    grants: false,
    reads: "ownPlaces",
    network: "floor",
    unixSockets: true,
    cliTmp: "own",
    tmpdir: "scratch",
    // Locked in either layout, clean or marked: it needs no login of the owner's. Its sandbox reaches neither
    // the code host nor the SSH agent, so fushid pushes its branch from outside it (the owner pushes a
    // checkout-layout tree's), and setup steps run in a sandbox of their own. Owner decisions 2026-11-17 (a
    // clone-layout tree, which gets no path-based risk checks) and 2026-12-09 (a checkout-layout tree, which
    // reads the owner's home).
    credentials: "locked",
    repoShared: "write",
  },
  env: "developer",
  instructions: "repo",
  memory: "repo",
  skills: "repo",
  prompt: { base: "runtime", rules: "coding" },
  dial: "relaxed",
  clientComposed: "never",
  model: { tier: "deep", maxTurns: 300, turnLimitMs: 60 * 60_000 },
  codingTurns: true,
  replies: "progress",
  ruleOfTwo: {
    without: "privateData",
    // Safeguards §2.3: its branch, its MR and the MR's changes (a card each where its reads aren't
    // restricted).
    outflows: ["push_branch", "draft_mr", "update_mr"],
  },
  // Safeguards §5 offers the researcher to group and owner sessions; a coding session has its doc hosts.
  research: "none",
  knowledge: "none",
  shows: { docAudiences: false, codeReadHints: false },
  repos: "own",
  userLevel: "allowed",
  topics: { read: "none", writes: "ownerOnly", kinds: "factsAndNotes", promote: false },
  keys: {
    manifest: "coding",
    lock: "coding",
    followUps: "coding",
    followUpCap: "dm",
    bashTimeout: "coding",
  },
};

/** Every profile's clean definition, by id: read only through `profileDef`, with the session's mark. */
const CLEAN: { readonly [P in SessionProfile]: ProfileDef & { readonly id: P } } = {
  owner: OWNER as ProfileDef & { id: "owner" },
  group: GROUP as ProfileDef & { id: "group" },
  coding: CODING as ProfileDef & { id: "coding" },
};

/**
 * The registry: every profile by id, with the fields every variant shares (`ProfileBase`). A session's own
 * definition is `profileDef(id, { outside })`, which picks the profile's tainted variant once the session
 * is marked: nothing exported gives the clean definition's variant fields without the mark.
 */
export const PROFILES: { readonly [P in SessionProfile]: ProfileBase & { readonly id: P } } = CLEAN;

// ---- Variants (safeguards §4 "What taint changes", step 4) ----

/**
 * The owner's choice for a marked owner-DM session (owner decision 2026-12-13, `sessions.ownerDm`): it keeps
 * its clean profile's built-ins, network, folder grants and environment, with the owner's credentials
 * `locked` (`credentialsWhenMarked: locked`, the default) or `readable` (`open`).
 */
export interface KeepSpec {
  readonly credentials: ProfileDef["sandbox"]["credentials"];
}

/** A session's outside-content mark, as the definition lookup takes it (src/core/risk/outside.ts). */
export interface ProfileMark {
  readonly outside: boolean;
  /**
   * The owner's `sessions.ownerDm.whenMarked: keep` for this session (`keepWhenMarked`): once marked it is the
   * kept owner, not the tainted one. Absent: the tainted owner (the narrower), so a caller that forgets it
   * fails closed. Ignored while the session is clean, and for a profile with no variants.
   */
  readonly keep?: KeepSpec;
}

/**
 * What a variant may change of its profile, and nothing else: its built-in tools, its sandbox's network,
 * folder grants and credentials, whether it writes the places its repo's coding sessions share
 * (`repoShared`), and its process environment. Each must be the profile's own or narrower (the registry
 * test checks). fushid's tools, the Rule of Two's leg and outflows, the working folder, the writes and
 * reads, the prompt and the keys are the profile's: a variant can't drop an outflow, so it can't fail open.
 */
export interface VariantSpec {
  readonly builtin: readonly string[];
  readonly network: ProfileDef["sandbox"]["network"];
  readonly grants: boolean;
  readonly credentials: ProfileDef["sandbox"]["credentials"];
  readonly repoShared: ProfileDef["sandbox"]["repoShared"];
  readonly env: ProfileDef["env"];
}

/** The fields every variant of a profile shares: its definition less what `VariantSpec` may change. */
export type ProfileBase = Omit<ProfileDef, "tools" | "sandbox" | "env"> & {
  readonly tools: Omit<ProfileDef["tools"], "builtin">;
  readonly sandbox: Omit<ProfileDef["sandbox"], "network" | "grants" | "credentials" | "repoShared">;
};

/**
 * The tainted owner (safeguards §2.5, §4 step 5): an owner session that read outside content resumes in
 * it. No network in its sandbox; no `WebFetch` or `WebSearch` (its web is the quarantined researcher, §5,
 * from the owner's own messages: `research` is shared by type, and a question it wrote is refused); its
 * folder grants paused in all four places (the sandbox, the risk check's workspace, the guard's file scope,
 * the grant apply), so it writes only its own places; the owner's credentials locked (owner decision
 * 2026-12-05: its shell and file tools read no Keychain or credential file; with no network they would serve
 * nothing, and a secret read could go into a reply or a file); and fushid's basic environment, not the
 * owner's shell, so no token the owner's shell holds reaches it. Its outflows are still the owner's, refused
 * by name at every call (./ruleoftwo.ts).
 */
const OWNER_TAINTED: VariantSpec = {
  builtin: OWNER_BUILTINS.filter((t) => t !== "WebFetch" && t !== "WebSearch"),
  network: "none",
  grants: false,
  credentials: "locked",
  repoShared: "write",
  env: "basic",
};

/**
 * The marked coding session (clean writers step 4, owner decision 2026-12-19): a coding session that read
 * outside content, or started from a brief a marked session suggested, resumes in it. It keeps its clean
 * profile's tools, network, credentials and environment; what changes is what later sessions of its repo
 * would read. Its repo memory goes to a held copy of its own (seeded from the approved memory as each of its
 * processes opens): each turn's changes there go to the owner on one card with their full text, and reach
 * the folder later sessions read only on the owner's tap. FUSHI's repo memory folder and the repo's
 * `writable` folders are read-only to it, in the sandbox, so neither a file tool nor a shell command writes
 * past the hold. Its `push_branch`, `draft_mr` and `update_mr` each need the owner's card (not a variant
 * field: the session manager reads the mark at each call, src/core/sessions/publish.ts).
 */
const CODING_TAINTED: VariantSpec = {
  builtin: CODING_BUILTINS,
  network: "floor",
  grants: false,
  credentials: "locked",
  repoShared: "read",
  env: "developer",
};

/**
 * The kept owner (owner decision 2026-12-13, `sessions.ownerDm.whenMarked: keep`): an owner DM session that
 * read outside content keeps its clean profile's built-ins (the web), its sandbox's network floor and its
 * folder grants. The owner accepted that a steered session can use them without a tap, as in a Claude Code
 * session with permission checks off. What it keeps from the tainted owner: the mark itself and all it
 * carries, its outflows refused by name (./ruleoftwo.ts, but for the web), the cards of every risky action;
 * and, unless the owner opens them (`credentialsWhenMarked: open`), the credentials locked: its shell and
 * file tools read no keychain file (the login and System keychains), SSH private key or token file, and its
 * environment drops the credential-named variables the owner passes on purpose (`ownerMinusCredentials`).
 * Not the data protection keychain: the CLI's sandbox always reaches the Keychain service, which answers a
 * program's Keychain API calls for it past any file deny (safeguards §4 item 8, §8). With them open it is the clean owner's
 * shape, so its process needn't restart at the mark.
 */
function ownerKept(credentials: KeepSpec["credentials"]): VariantSpec {
  return {
    builtin: OWNER_BUILTINS,
    network: "floor",
    grants: true,
    credentials,
    repoShared: "write",
    env: credentialsLocked({ credentials }) ? "ownerMinusCredentials" : "ownerMinusSecrets",
  };
}

/**
 * The profiles with variants, and each one's: `tainted`, and for the owner's DM `kept` by its credentials
 * (`KeepSpec`). A coding session has only its tainted variant (clean writers step 4).
 */
export const VARIANTS = {
  owner: { tainted: OWNER_TAINTED, kept: { locked: ownerKept("locked"), readable: ownerKept("readable") } },
  coding: { tainted: CODING_TAINTED },
} as const satisfies Partial<
  Record<
    SessionProfile,
    {
      readonly tainted: VariantSpec;
      readonly kept?: { readonly [C in KeepSpec["credentials"]]: VariantSpec };
    }
  >
>;
/** A profile with a tainted variant: its definition lookup needs the session's mark. */
export type VariantProfile = keyof typeof VARIANTS;

/** A definition with a variant's changes applied. */
function withVariant(base: ProfileDef, v: VariantSpec): ProfileDef {
  return {
    ...base,
    tools: { ...base.tools, builtin: v.builtin },
    sandbox: {
      ...base.sandbox,
      network: v.network,
      grants: v.grants,
      credentials: v.credentials,
      repoShared: v.repoShared,
    },
    env: v.env,
  };
}

const TAINTED: Readonly<Record<VariantProfile, ProfileDef>> = {
  owner: withVariant(OWNER, OWNER_TAINTED),
  coding: withVariant(CODING, CODING_TAINTED),
};

/** The kept variants: the owner's DM only (`keepWhenMarked`). */
const KEPT: Readonly<
  Partial<Record<VariantProfile, { readonly [C in KeepSpec["credentials"]]: ProfileDef }>>
> = {
  owner: {
    locked: withVariant(OWNER, VARIANTS.owner.kept.locked),
    readable: withVariant(OWNER, VARIANTS.owner.kept.readable),
  },
};

/**
 * Whether a marked session of this profile tells the owner so in a line of its own (the mark notice): a chat
 * conversation does; a coding session's mark shows on its cards instead (its push, its PR, its held repo
 * memory: clean writers step 4).
 */
export function announcesMark(id: SessionProfile): boolean {
  return profileDef(id).kind === "chat";
}

/** Whether a profile has a tainted variant: its session's process restarts into it at the mark. */
export function hasVariant(id: SessionProfile): id is VariantProfile {
  return Object.hasOwn(VARIANTS, id);
}

/**
 * A marked session's kept variant for `keep`: by its credentials, and the narrower `locked` for a value this
 * doesn't know.
 */
function keptDef(id: VariantProfile, keep: KeepSpec): ProfileDef {
  const k = KEPT[id];
  // A profile with no kept variant is its tainted one (fail closed: the narrower).
  if (!k) return TAINTED[id];
  return credentialsLocked(keep) ? k.locked : k.readable;
}

/**
 * A profile's definition; an id the registry doesn't hold throws. For a profile with variants the
 * session's mark picks one (the tainted owner once `outside`, the kept owner when the mark also carries the
 * owner's `keep`), and is required by type: without it only the fields every variant shares come back
 * (`ProfileBase`), so a caller that forgets the mark can't read the clean, wider tools, sandbox or
 * environment. Resolve it at each use from the session's mark now (`live.integrity.outside`), never once for
 * a session's life: the mark rises mid-session.
 */
export function profileDef(id: Exclude<SessionProfile, VariantProfile>, mark?: ProfileMark): ProfileDef;
export function profileDef(id: SessionProfile, mark: ProfileMark): ProfileDef;
export function profileDef(id: SessionProfile): ProfileBase;
export function profileDef(id: SessionProfile, mark?: ProfileMark): ProfileDef {
  const d = (CLEAN as Partial<Record<string, ProfileDef>>)[id];
  if (!d) throw new Error(`unknown profile "${String(id)}"`);
  if (mark?.outside !== true || !hasVariant(id)) return d;
  return mark.keep ? keptDef(id, mark.keep) : TAINTED[id];
}

/** The owner's `sessions.ownerDm` as `keepWhenMarked` reads it (src/core/config/schema.ts). */
export interface OwnerDmSetting {
  readonly whenMarked: "restrict" | "keep";
  readonly credentialsWhenMarked: "locked" | "open";
}

/**
 * The owner's `sessions.ownerDm.whenMarked: keep` for one session (owner decision 2026-12-13), or undefined
 * (`restrict`, the default: the tainted owner). Only the owner's own DM conversations: a profile with
 * variants that serves the owner in the DM, and never a job run's session. Groups and the researcher have no
 * variant, and a coding session's only one is its tainted variant. A value this doesn't know is `restrict`, and a
 * `credentialsWhenMarked` it doesn't know is `locked`.
 */
export function keepWhenMarked(
  id: SessionProfile,
  jobRun: boolean,
  setting: OwnerDmSetting | undefined,
): KeepSpec | undefined {
  if (jobRun || !hasVariant(id) || setting === undefined) return undefined;
  const def = profileDef(id);
  if (def.audience !== "owner" || def.chat !== "dm") return undefined;
  const w = setting.whenMarked;
  switch (w) {
    case "keep":
      return { credentials: setting.credentialsWhenMarked === "open" ? "readable" : "locked" };
    case "restrict":
      return undefined;
    default: {
      const _unknown: never = w;
      return undefined;
    }
  }
}

/**
 * The fields a variant may change, as one key: two marks whose definitions share it run the same process
 * (built-ins, network, grants, credentials, environment), so a mark that doesn't change it needs no restart.
 */
export function variantKey(def: ProfileDef): string {
  return JSON.stringify([
    [...def.tools.builtin].sort(),
    def.sandbox.network,
    def.sandbox.grants,
    def.sandbox.credentials,
    def.env,
    // Appended, so a profile whose shared places it writes don't change keeps the key it had.
    ...(def.sandbox.repoShared === "read" ? ["repoSharedRead"] : []),
  ]);
}

/** Whether `id` names a profile (a row read from somewhere that may hold anything). */
export function isProfile(id: string): id is SessionProfile {
  return (PROFILE_IDS as readonly string[]).includes(id);
}

/** Whether a profile's sessions are offered fushid's tool `tool`. */
export function offers(id: SessionProfile, tool: string): boolean {
  return profileDef(id).tools.fushi.includes(tool);
}

// ---- Reading an enum field: every switch is exhaustive, and a value it doesn't know takes the narrowest
// answer, so a definition with a new value fails closed until the reader learns it. ----

/**
 * Whether a call that is one of the profile's outflows is refused now (the Rule of Two, safeguards §2.5):
 * never for a profile without private data, once tainted for one without untrusted content, and always for
 * any other leg (a profile that has both: no channel out).
 */
export function outflowsRefused(def: ProfileBase, outside: boolean): boolean {
  const w = def.ruleOfTwo.without;
  switch (w) {
    case "privateData":
      return false;
    case "untrustedContent":
      return outside;
    default: {
      const _unknown: never = w;
      return true;
    }
  }
}

/**
 * Whether its shell and file tools are denied the owner's credentials (./profiles.ts `secretReadDenies`):
 * `locked`, and a value this doesn't know.
 */
export function credentialsLocked(sandbox: Pick<ProfileDef["sandbox"], "credentials">): boolean {
  const c = sandbox.credentials;
  switch (c) {
    case "readable":
      return false;
    case "locked":
      return true;
    default: {
      const _unknown: never = c;
      return true;
    }
  }
}

/**
 * Whether the profile's outflows may ever close (so the guard needs its refusal hook): every leg but
 * `privateData`, an unknown one included.
 */
export function outflowsMayClose(def: ProfileBase): boolean {
  return def.ruleOfTwo.without !== "privateData";
}

/**
 * Whether a clean session of this profile fetches a URL the owner typed with no card (safeguards §2.4): only
 * where cleanliness is the leg it is built without.
 */
export function cleanFetchesTyped(def: ProfileBase): boolean {
  const w = def.ruleOfTwo.without;
  switch (w) {
    case "untrustedContent":
      return true;
    case "privateData":
      return false;
    default: {
      const _unknown: never = w;
      return false;
    }
  }
}

/**
 * Whether someone other than the owner may ask in it (the asker is the message's sender, and its requests
 * and jobs stay in its chat): a chat's members, and any audience it doesn't know.
 */
export function othersAsk(def: ProfileBase): boolean {
  const a = def.audience;
  switch (a) {
    case "owner":
      return false;
    case "members":
      return true;
    default: {
      const _unknown: never = a;
      return true;
    }
  }
}

/**
 * Whether it answers in a group: compact, no progress card, the group's follow-up rules and lines. A chat
 * kind it doesn't know reads as a group.
 */
export function inGroup(def: ProfileBase): boolean {
  const c = def.chat;
  switch (c) {
    case "dm":
    case "none":
      return false;
    case "group":
      return true;
    default: {
      const _unknown: never = c;
      return true;
    }
  }
}

/** Whether it serves a chat (jobs and follow-ups are a chat's): not `none`, nor a value it doesn't know. */
export function hasChat(def: ProfileBase): boolean {
  const c = def.chat;
  switch (c) {
    case "dm":
    case "group":
      return true;
    case "none":
      return false;
    default: {
      const _unknown: never = c;
      return false;
    }
  }
}

/**
 * Whether a session of this profile may call `research` at all (safeguards §5): people's messages, or those
 * and a question; not `none`, nor a value it doesn't know.
 */
export function mayResearch(def: ProfileBase): boolean {
  const r = def.research;
  switch (r) {
    case "messages":
    case "messagesOrQuestion":
      return true;
    case "none":
      return false;
    default: {
      const _unknown: never = r;
      return false;
    }
  }
}

/** What a session has read, as `writtenQuestions` judges it. */
export interface ResearchState {
  /** It read outside content (safeguards §4). */
  readonly outside: boolean;
  /** It read internal docs through a pack's manifest tool (src/core/risk/outside.ts `privateSource`). */
  readonly readPrivate: boolean;
}

/**
 * What its `research` does now with questions the session wrote (safeguards §5, §2.5): `run` them at once
 * (a clean owner session that read nothing private through a pack's tools), put them on one approval card
 * in the owner's DM (`card`: a tainted owner session, whose written questions are an outflow the owner
 * approves, or a clean one that read internal docs through a pack's tool, since a question could carry their text
 * to the web), or `refuse` them (people's messages only, `none`, or a value it doesn't know).
 */
export function writtenQuestions(def: ProfileBase, s: ResearchState): "run" | "card" | "refuse" {
  const r = def.research;
  switch (r) {
    case "messagesOrQuestion":
      return outflowsRefused(def, s.outside) || s.readPrivate !== false ? "card" : "run";
    case "messages":
    case "none":
      return "refuse";
    default: {
      const _unknown: never = r;
      return "refuse";
    }
  }
}

/**
 * The reply path's chat style (src/core/replychecks/path.ts): `compact` for a group's replies, and for any
 * value it doesn't know (checked first, refused past the limit); `conversational` for the DM's.
 */
export function chatStyle(def: ProfileBase): "compact" | "conversational" {
  const r = def.replies;
  switch (r) {
    case "compact":
      return "compact";
    case "conversational":
    case "progress":
      return "conversational";
    default: {
      const _unknown: never = r;
      return "compact";
    }
  }
}
