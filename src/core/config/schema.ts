// Config file schemas (T3): the persona's ACL, the persona config and the repo registry. Unknown fields
// are refused.
import { z } from "zod";
import { checkHostPattern, coveredBy, hostPatternArray, hostPatternList } from "../network/hosts.ts";
import { GITHUB_REPO } from "../upgrade/github.ts";
import { UPSTREAM } from "../upgrade/upstream.ts";
import { FIELD_PATH } from "./fieldpath.ts";
import { internalId } from "./ids.ts";

/** A persona's ID is part of every path and of its branch prefix. */
export const PERSONA_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Same shape the manifest runner accepts for a `repo` argument. */
/** A chat's short name in the ACL (T14): restricted knowledge docs name their audience by it. */
export const CHAT_HANDLE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
export const REPO_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A skill or tool-script source's id (persona config `skills.sources`, `lock.yaml`, `{source:<id>}`). */
export const SOURCE_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const BRANCH_PREFIX = /^[a-z0-9][a-z0-9._-]{0,31}\/$/;

/** Every allowlisted chat is a group; its kind sets the context dial's default there. */
export const GroupKind = z.enum(["team", "oncall"]);
export type GroupKind = z.infer<typeof GroupKind>;

/**
 * The ACL schema for the adapters in fushid's module map (their names: the prefixes an internal ID may carry);
 * chats, people and the tenant are internal IDs.
 */
export function aclSchema(adapters: readonly string[]) {
  const iid = internalId(adapters);
  const common = {
    id: iid,
    /** The group's kind, the context dial's default for it: `team` (light) or `oncall` (serious). */
    kind: GroupKind.default("team"),
    allowExternalMembers: z.boolean().default(false),
    /**
     * The chat's short name (T14): lowercase letters, digits and hyphens, unique across chats. A restricted
     * knowledge doc names its audience by these; made from the group's name on Allow, set with `/fushi name`.
     */
    handle: z
      .string()
      .regex(CHAT_HANDLE, "a short name: lowercase letters, digits and hyphens, starting with a letter")
      .optional(),
    /**
     * User-level data in this chat (skills and packs, owner decision 2026-11-14): `allowed` lets replies here
     * carry identifiers (IDs such as user, account and record IDs, raw log lines) and gives the chat's
     * group session the packs' `user-level` group tools. Phone numbers, emails and secrets are still
     * blocked. Off unless the owner turns it on (`/fushi userlevel <chat> on`, or the setup card); never in
     * effect while the group has members from outside your organisation.
     */
    userLevel: z.literal("allowed").optional(),
  };
  /** A chat FUSHI answers in: when mentioned (`mention`), or every message (`active`). */
  const answered = z
    .object({
      ...common,
      mode: z.enum(["mention", "active"]),
      /** Whom FUSHI answers in this chat: everyone in it, or named people. */
      answer: z.union([z.literal("everyone"), z.array(iid).min(1)], {
        error: "who FUSHI answers here: `everyone` or a list of people",
      }),
    })
    .strict();
  /**
   * `post_only`: only the verified owner is heard here (an @mention to summon FUSHI, handled with the group
   * profile, and `/fushi stop`); everything else is dropped. FUSHI posts only on the owner's explicit
   * instruction, never from an automatic path. `answer` is refused: the owner is the only one heard.
   */
  const postOnly = z
    .object({
      ...common,
      mode: z.literal("post_only"),
      answer: z.never({ error: "a post_only chat answers no one: remove `answer`" }).optional(),
    })
    .strict();
  const chat = z.discriminatedUnion("mode", [answered, postOnly], {
    error: "mode: mention, active or post_only",
  });
  /** A bot whose messages are read as data only, in the chats named here or in every allowlisted group. */
  const alertSource = z
    .object({
      id: iid,
      chats: z.union([z.literal("all"), z.array(iid).min(1)]),
    })
    .strict();
  return z
    .object({
      /**
       * The file's shape (src/core/config/version.ts `ACL_FILE`): 1, today's; absent reads as 1. A newer one
       * is refused before this schema runs. ACL v2 (colleague DMs and tiers) will be `schemaVersion: 2`.
       */
      schemaVersion: z.literal(1).optional(),
      owner: z.object({ id: iid, tenantId: iid }).strict(),
      chats: z.array(chat).default([]),
      alertSources: z.array(alertSource).default([]),
      cannedReplyForSameTenant: z.boolean().default(false),
    })
    .strict()
    .superRefine((acl, ctx) => {
      const chats = new Set<string>();
      const handles = new Set<string>();
      acl.chats.forEach((c, i) => {
        if (chats.has(c.id))
          ctx.addIssue({ code: "custom", path: ["chats", i, "id"], message: "duplicate chat" });
        chats.add(c.id);
        if (c.handle === undefined) return;
        if (handles.has(c.handle))
          ctx.addIssue({ code: "custom", path: ["chats", i, "handle"], message: "duplicate short name" });
        handles.add(c.handle);
      });
      const sources = new Set<string>();
      acl.alertSources.forEach((s, i) => {
        if (sources.has(s.id))
          ctx.addIssue({
            code: "custom",
            path: ["alertSources", i, "id"],
            message: "duplicate alert source",
          });
        if (s.id === acl.owner.id)
          ctx.addIssue({
            code: "custom",
            path: ["alertSources", i, "id"],
            message: "the owner is not a bot",
          });
        sources.add(s.id);
        if (s.chats === "all") return;
        const named = new Set<string>();
        s.chats.forEach((chatId, j) => {
          const path = ["alertSources", i, "chats", j];
          if (named.has(chatId)) ctx.addIssue({ code: "custom", path, message: "duplicate chat" });
          if (!chats.has(chatId))
            ctx.addIssue({ code: "custom", path, message: "chat not in the allowlist" });
          named.add(chatId);
        });
      });
    });
}

export type Acl = z.infer<ReturnType<typeof aclSchema>>;
export type AclChat = Acl["chats"][number];
export type AclAlertSource = Acl["alertSources"][number];

/**
 * A `sessions.taint.tools` key: `<pack>/<tool>`, by src/core/manifests/schema.ts `PACK_NAME` and `TOOL_NAME`
 * (written out: that module imports this one through ./args.ts; test/taint-config.test.ts keeps them equal).
 */
export const TAINT_KEY = /^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9_]{0,63}$/;

/**
 * The persona config, `personas/<persona>/config.yaml` (optional; every field has a default). Read at
 * startup. `backfill` caps the history read at start (T5): messages sent while fushid was down.
 */
/** Why a `sessions.trustedFolders` entry can't be trusted (safeguards §4), or undefined. */
export function trustedFolderProblem(p: string): string | undefined {
  if (!(p.startsWith("/") || p.startsWith("~/"))) return "an absolute or ~/ path";
  const norm = p.replace(/\/+$/, "");
  if (norm.split("/").some((x) => x === ".." || x === ".")) return "no . or .. segments";
  if (norm === "" || norm === "~" || /^\/(Users|home)(\/[^/]+)?$/.test(norm))
    return "not the home folder itself";
  if (/^\/(tmp|private|var|Volumes|Users\/Shared)(\/|$)/.test(norm)) return "not a temp or shared folder";
  if (/^~\/(Downloads|Desktop|Library|\.ssh|\.claude|\.fushi)(\/|$)/.test(norm))
    return "not a folder where other content lands, ~/Library, ~/.ssh, ~/.claude or FUSHI's home";
  return undefined;
}

const trustedFolder = z
  .string()
  .min(2)
  .max(500)
  .superRefine((p, ctx) => {
    const why = trustedFolderProblem(p);
    if (why) ctx.addIssue({ code: "custom", message: `trusted folder ${p}: ${why}` });
  });

/**
 * A registrable domain (`example-corp.test`): a lower-case ASCII host name of two labels or more, no
 * wildcard, no IP (an IDN written as its `xn--` form).
 */
const registrableDomain = z
  .string()
  .max(253)
  .refine((d) => {
    const c = checkHostPattern(d);
    return c.ok && c.kind === "name" && d.split(".").length >= 2;
  }, "a registrable domain, like example-corp.test: lower case, no wildcard, no IP");

/** The most `sessions.internalHosts` holds, its old name's entries merged in. */
const INTERNAL_HOSTS_MAX = 200;

export const PersonaConfig = z
  .object({
    /**
     * The file's shape (src/core/config/version.ts `CONFIG_FILE`): 1, today's; absent reads as 1 (`fushi config
     * migrate` writes it). A newer one is refused before this schema runs, naming the version it needs.
     */
    schemaVersion: z.literal(1).optional(),
    /**
     * The chat adapter this persona runs on: a name in fushid's module map (src/daemon/modules.ts). Absent,
     * the map's default. Read at start; the registry records it at the first start, and a later start with
     * another is refused (internal IDs in the registry, the ACL and topics would no longer resolve).
     */
    adapter: z
      .string()
      .regex(/^[a-z][a-z0-9]{0,31}$/, "an adapter name: lowercase letters and digits")
      .optional(),
    /**
     * The packs this persona loads at start (T14), in load order: bundled ones (`git`, `knowledge`) from
     * the install, every other from `~/.fushi/packs/<name>/`. Nothing loads because it sits in a folder.
     */
    packs: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, "a pack name: lowercase letters, digits and dashes"))
      .max(20)
      .refine((p) => new Set(p).size === p.length, "pack names must be unique")
      .default(["git", "knowledge"]),
    /**
     * Skill and tool-script sources (skills and packs): where each comes from. fushid fetches a source into
     * its own mirror and writes pinned, immutable snapshots under `~/.fushi/sources/<id>@<commit>/`; the
     * persona's `lock.yaml` says which commit each source is pinned to and which skills each session kind
     * gets. A source is a git URL or a local repo path (read through git, never its working tree).
     */
    skills: z
      .object({
        sources: z
          .record(
            z.string().regex(SOURCE_ID, "a source id: lowercase letters, digits, - and _"),
            z
              .object({
                /** A git URL, or a local repo (absolute or `~/`): only its commits are read. */
                git: z.string().min(1).max(500),
                /** The branch the daily check follows. */
                ref: z
                  .string()
                  .regex(/^[A-Za-z0-9._/-]{1,200}$/, "a branch name")
                  .refine((r) => !r.includes("..") && !r.startsWith("-"), "a branch name")
                  .default("main"),
              })
              .strict(),
          )
          .default({}),
        /** Hours between update checks (one a day by default). */
        checkEveryHours: z
          .number()
          .positive()
          .max(24 * 14)
          .default(24),
      })
      .strict()
      .prefault({}),
    /**
     * Internal tools whose access refreshes unattended but needs a full login by a person now and then
     * (T13): how long one login lasts, and how to log in again. The owner records each login with
     * `/fushi login <id>` (or `fushi logins record <id>`); fushid reminds the owner 3 days and 1 day before
     * it runs out, and at expiry. The real entries are deployment specifics: they stay in the persona folder.
     */
    logins: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "lowercase letters, digits, - and _"),
            label: z.string().min(1).max(80),
            refreshDays: z.number().positive().max(400),
            how: z.string().min(1).max(300),
          })
          .strict(),
      )
      .max(50)
      .default([])
      .refine((l) => new Set(l.map((x) => x.id)).size === l.length, "login ids must be unique"),
    backfill: z
      .object({
        /** Read at most this far back, whatever the chat's cursor says. */
        lookBackHours: z.number().positive().max(168).default(24),
        /** Read at most the newest this many messages per chat. */
        maxMessagesPerChat: z.int().min(1).max(1000).default(200),
      })
      .strict()
      .prefault({}),
    /**
     * Alert sources (T5, the ACL's `alertSources`) where the platform doesn't push other bots' messages
     * (`capabilities.botMessagesPushed: false`): every served group with an alert source listed for it is polled, its history read every
     * `pollSeconds` (owner decision: 60; at least 10) for the bots' messages since the last poll. Read
     * live; 0 turns the poll off (alert sources are then heard only by the history read at start and after
     * a drop).
     */
    alerts: z
      .object({
        pollSeconds: z
          .int()
          .min(0)
          .max(3600)
          .refine((n) => n === 0 || n >= 10, "0 (off) or at least 10 seconds")
          .default(60),
      })
      .strict()
      .prefault({}),
    /** Agent SDK sessions (T7). */
    sessions: z
      .object({
        /**
         * Internal hosts, the organisation's own: the sandbox's network allowlist for owner and coding
         * sessions and the risk classifier's "inside your organisation" test (src/core/network/hosts.ts):
         * `example.com` matches itself and its subdomains, `*.example.com` its subdomains only, an IPv4
         * address only itself. fushid adds to it when the owner taps "Allow for sessions" on a blocked-host
         * card (never the model). The deprecated `companyHosts` below is merged in at load.
         */
        internalHosts: hostPatternList(INTERNAL_HOSTS_MAX),
        /**
         * Deprecated (the old name of `internalHosts`): still accepted, so a config written for it loads (and
         * a rollback to a release that knew only this name still loads a file that keeps it), and merged into
         * `internalHosts` at load; fushid's start log and `fushi doctor` say to rename it. The blocked-host
         * card's "Allow for sessions" adds to this key while the file has it, never a second key beside it.
         * Read `internalHosts`, never this.
         */
        companyHosts: hostPatternArray(INTERNAL_HOSTS_MAX).optional(),
        /**
         * Public documentation hosts a session's `WebFetch` may read without the owner's tap, besides the
         * internal hosts. Same patterns; empty by default.
         */
        publicDocHosts: hostPatternList(50),
        /**
         * Documentation hosts a coding session may reach (T12, Q6), besides the internal hosts: its `WebFetch`
         * and its process's network allowlist. Owner-maintained; fushid reads it again when config.yaml
         * changes. Content fetched from them marks the session. Same patterns; empty by default.
         */
        docHosts: hostPatternList(100),
        /**
         * The network floor (safeguards §3): which hosts outsiders can't read. A session's sandbox reaches
         * only `internalHosts`, `docHosts` and repo `hosts` entries a `private` pattern covers (the same
         * pattern, or a wider one). `multiTenant` hosts (package registries, code hosts, SaaS APIs where any
         * tenant can receive data) are denied in every sandbox, and reached only through pack tools and
         * fushid's own tools. `credentialed` hosts (an internal API that accepts the owner's own login token,
         * which a CLI keeps in the home an owner session can read) are the same: denied in every sandbox,
         * reached only through manifest tools' per-call proxy, and never allowed from a host card. An entry
         * no kind covers counts as multi-tenant (fail closed); fushid lists those at start for the owner to
         * classify. Same patterns; all empty by default. A `private` entry a `credentialed` pattern covers is
         * dropped at load: credentialed wins.
         */
        hostKinds: z
          .object({
            private: hostPatternList(200),
            multiTenant: hostPatternList(200),
            credentialed: hostPatternList(200),
          })
          .strict()
          .transform((k) => ({ ...k, private: k.private.filter((h) => !coveredBy(h, k.credentialed)) }))
          .prefault({}),
        /**
         * Folders the owner trusts (safeguards §4): a session that reads files in them stays clean, so
         * "summarise my notes and post them" needs no `/fushi send`. Anything that can write such a folder
         * becomes trusted, so no session writes in one (its sandbox denies it, and no grant is offered
         * there). Up to 20 absolute or `~/` paths; empty by default. Never the home itself, a folder where
         * other content lands (`~/Downloads`, `~/Desktop`, the temp folders), `~/Library`, `~/.ssh`,
         * `~/.claude`, or FUSHI's runtime home (checked at load).
         */
        trustedFolders: z.array(trustedFolder).max(20).default([]),
        /**
         * The owner's taint per pack tool (safeguards §4, owner decision 2026-11-21), read at start. Each key
         * is `<pack>/<tool>`, a pack manifest tool only (FUSHI's and Claude's own tools, the web, messages,
         * alerts, carried marks, Bash: never). `mark`: the tool's result marks the session in every profile,
         * whatever its data class. `{ mode: clean, hash }`: its result keeps an owner session clean while
         * the tool's manifest hash (as loaded; `fushi doctor` shows it) is `hash`; ignored in groups and
         * coding sessions, on a passthrough tool and on another hash (the tool marks by its class again).
         * Absent by default; an older release refuses the key.
         */
        taint: z
          .object({
            tools: z
              .record(
                z
                  .string()
                  .regex(TAINT_KEY, "`<pack>/<tool>`: a pack's name, a slash and one of its tools' names"),
                z.union([
                  z.literal("mark"),
                  z
                    .object({
                      mode: z.literal("clean"),
                      hash: z.string().regex(/^[0-9a-f]{16}$/, "the tool's manifest hash: 16 hex digits"),
                    })
                    .strict(),
                ]),
              )
              .refine((t) => Object.keys(t).length <= 100, "at most 100 tools")
              .default({}),
          })
          .strict()
          .optional(),
        /**
         * What a session's environment takes from the owner's (safeguards §3, owner decision 2026-11-20).
         * Variables whose name looks like a credential (src/core/process/envshape.ts: a token, secret,
         * password, API or private key, cookie, JWT, `AUTH` as a word, a trailing `_KEY`, …) are stripped
         * from owner and coding sessions. `pass` lists exact names the owner wants passed anyway; empty by
         * default. FUSHI's own and the chat platform's bot credentials (`FUSHI_SECRET_*`, and each adapter
         * module's secret names and patterns) are never passed, listed or not. A tainted owner session gets fushid's basics only.
         */
        env: z
          .object({
            pass: z
              .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "an exact variable name"))
              .max(50)
              .default([]),
          })
          .strict()
          .prefault({}),
        /** Running turns at once, of which coding turns (T12 Q1: 4), and warm Claude Code processes. */
        maxRunningTurns: z.int().min(1).max(32).default(6),
        maxCodingTurns: z.int().min(0).max(8).default(4),
        /** Open coding sessions at once (T12 Q1); a further approved brief waits and starts when one closes. */
        maxCodingSessions: z.int().min(1).max(32).default(6),
        maxWarmProcesses: z.int().min(1).max(32).default(8),
        /** A warm process with no turn is closed after this many minutes; the next turn resumes it. */
        warmMinutes: z.int().min(1).max(240).default(30),
        /**
         * Background work (subagents, background Bash, other tasks the CLI runs past a turn's result) keeps
         * its turn open; past this many minutes the asker is told once that FUSHI is still working on it in
         * the background. After that the turn's own time limit applies once more.
         */
        backgroundLimitMinutes: z.int().min(1).max(240).default(15),
        /** A style entry's size cap, in characters. */
        styleEntryMaxChars: z.int().min(20).max(1000).default(300),
        /**
         * Follow-ups (docs/m0/walkthroughs/followups.md): a message for a running turn joins it at its next
         * tool call, per profile (job runs never); read at each message. Off: it waits for the next turn.
         */
        followUps: z
          .object({
            owner: z.boolean().default(true),
            group: z.boolean().default(true),
            coding: z.boolean().default(true),
          })
          .strict()
          .prefault({}),
        /** Follow-ups one turn may take (Q3): the owner's DM and coding sessions, and groups. */
        followUpCap: z
          .object({
            dm: z.int().min(1).max(10).default(5),
            group: z.int().min(1).max(10).default(3),
          })
          .strict()
          .prefault({}),
        /**
         * Wall-clock limit of one Bash command, in seconds, per profile (T10; group sessions have no Bash),
         * background commands included: the session's Claude Code limit (`BASH_DEFAULT_TIMEOUT_MS`,
         * `BASH_MAX_TIMEOUT_MS`) and the guard, which caps every Bash call's `timeout` at it. The defaults
         * (owner 120, coding 600) await the owner's decision.
         */
        bashTimeoutSeconds: z
          .object({
            owner: z.int().min(5).max(3600).default(120),
            coding: z.int().min(5).max(3600).default(600),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /**
     * Coding sessions (T12, walkthrough docs/m0/walkthroughs/coding.md): the disk floor on the worktrees'
     * volume (Q3: new coding work pauses below `diskPauseGiB` free and resumes at `diskResumeGiB`), the idle
     * cleanup (Q2) and the MR watch (Q10).
     */
    coding: z
      .object({
        diskPauseGiB: z.number().positive().max(10_000).default(20),
        diskResumeGiB: z.number().positive().max(10_000).default(30),
        idleCardDays: z.number().positive().max(365).default(7),
        idleCloseDays: z.number().positive().max(365).default(3),
        mrCheckMinutes: z.int().min(1).max(1440).default(10),
      })
      .strict()
      .refine((c) => c.diskResumeGiB > c.diskPauseGiB, "diskResumeGiB must be above diskPauseGiB")
      .prefault({}),
    /** Routing inside a chat (T6): what the small model may pick from. */
    routing: z
      .object({
        /** Open episodes of the chat offered as candidates, most recent first. */
        maxOpenEpisodes: z.int().min(1).max(100).default(20),
        /** Long-running topics of the chat offered as candidates. */
        maxTopics: z.int().min(0).max(100).default(20),
        /** An episode with no activity for this many days closes (reopened by a reply chain or exact ID). */
        episodeIdleDays: z.number().positive().max(90).default(7),
        /**
         * A person's episode with their activity this recent is their active one: certain in groups when it
         * is the only one; in the owner's DM it only goes first among the model's candidates (Q3).
         */
        activeWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(15),
        /**
         * How long an ask waits for its answer in the owner's DM and in groups; then its held message goes
         * to the default the question stated (a new episode) and is answered there.
         */
        askWindowDmMinutes: z.number().positive().max(60).default(2),
        askWindowGroupMinutes: z.number().positive().max(60).default(5),
        /** Earlier single window: when set, it overrides both of the above. */
        askWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .optional(),
        /**
         * The chat window: a chat episode (the default for a conversation: unlabelled, never a candidate)
         * closes after this many idle minutes, and someone coming back to it after this long while other
         * labelled work is open in the chat promotes it to a labelled episode.
         */
        chatWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(30),
        /** The small model's hard timeout; past it (or on an error) the message is chat, never a question. */
        modelTimeoutMs: z.int().min(500).max(60_000).default(8_000),
        /** New alert episodes per chat per hour; more are only recorded (an alert storm). */
        alertEpisodesPerHour: z.int().min(1).max(100).default(5),
      })
      .strict()
      .prefault({}),
    /**
     * Topics (T11, walkthrough docs/m0/walkthroughs/topics.md): how many fushid makes from shared keys, how
     * many suggestion cards the model may cause, and the lifecycle's day counts. Nothing is ever deleted
     * automatically.
     */
    topics: z
      .object({
        /** Topics made from keys shared by two groups, per hour; more are only told to the owner. */
        autoPerHour: z.int().min(0).max(50).default(3),
        /** Suggestion cards (a new topic, a link) the model may cause per day, each kind. */
        suggestPerDay: z.int().min(0).max(50).default(3),
        /** A resolved or done topic with no activity this many days after it ended is archived. */
        archiveAfterDays: z.number().positive().max(3650).default(14),
        /** An open topic quiet this many days gets one nudge card per quiet stretch; never closed by itself. */
        nudgeAfterDays: z.number().positive().max(3650).default(30),
      })
      .strict()
      .prefault({}),
    /**
     * FUSHI's voice (T18): `on` false gives plain replies with only the ✅/👀 reactions (`/fushi voice
     * off`); `stickers` false sends no stickers (`/fushi stickers off`). fushid writes both from the owner's
     * command and keeps them in memory; the session header and the reply path read them.
     */
    voice: z
      .object({
        on: z.boolean().default(true),
        stickers: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    /** The reply path (T9): composition limits, the reply checks and the outbox. */
    replies: z
      .object({
        /** The overlap check: this many consecutive reply lines matching what the session read block it. */
        overlapLines: z.int().min(2).max(20).default(3),
        /** Lines shorter than this (trimmed) neither count nor break a run. */
        overlapMinChars: z.int().min(4).max(80).default(8),
        /** At least this long between two of a session's messages in one chat. */
        minGapMs: z.int().min(0).max(10_000).default(1_500),
        /**
         * Long work only: a stretch of a turn (up to its next reply) that did real work (not FUSHI's
         * bookkeeping) and is still running this long after the triggering message arrived (or, after a
         * reply, after that reply) gets a progress card in the owner's DM (activity and a Stop button,
         * never in a group); a normal reply gets only the ack reaction, then the answer.
         */
        progressAfterMs: z.int().min(0).max(60_000).default(20_000),
        /** A blocked reply goes back to its session this many times; then a fallback note. */
        maxRewrites: z.int().min(0).max(5).default(2),
        /** Waiting sends younger than this are sent after a restart; older ones are dropped. */
        resendWithinMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(60),
        /** Person-identifying patterns beyond the built-in ones (packs' policy patterns load here). */
        identifierPatterns: z
          .array(
            z
              .object({
                name: z.string().min(1).max(80),
                /** A JavaScript regex source, matched with the `u` flag. */
                regex: z.string().min(1).max(500).refine(validRegex, "not a valid regex"),
              })
              .strict(),
          )
          .max(50)
          .default([]),
      })
      .strict()
      .prefault({}),
    /**
     * What sessions start with (T16, walkthrough launchagent.md Q6, Q7): fushid captures the owner's
     * login-shell environment and filters secrets out (src/core/process/shellenv.ts). All read live.
     */
    process: z
      .object({
        /** The shell to capture from: `fish`, `zsh`, `bash` or an absolute path; default `$SHELL`. */
        shell: z
          .string()
          .regex(/^(?:fish|zsh|bash|\/[^\0\s]+)$/, "fish, zsh, bash or an absolute path")
          .optional(),
        /** Sessions' PATH, in order (`~/` expanded); unset: the shell's PATH. */
        path: z.array(z.string().min(1).max(500)).max(50).optional(),
        env: z
          .object({
            /** Names (or `*` globs) kept even when they look secret, and added to coding sessions'. */
            include: envNameList(),
            /** Names (or `*` globs) no session gets. */
            exclude: envNameList(),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /**
     * The eval suite (T17): `record` false (`/fushi evals off`) stops the live Recorder and the save
     * cards; files already under `~/.fushi/evals/` stay. Read live.
     */
    evals: z
      .object({
        record: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    /**
     * Upgrades (upgrade walkthrough §3 default 9): FUSHI's GitHub repo, `owner/name` (default: the
     * upstream, src/core/upgrade/upstream.ts), whose release tags `/fushi upgrade` installs, read through
     * GitHub's REST API (a private repo needs the read-only `FUSHI_GITHUB_TOKEN` secret). Read live. `repo`
     * (the old clone-based source) is still accepted but unused: `/fushi upgrade` says so in one line.
     */
    upgrade: z
      .object({
        github: z.string().regex(GITHUB_REPO, "a GitHub repo, owner/name").default(UPSTREAM),
        /** Unused since releases come from GitHub; kept so an older config still loads. */
        repo: z.string().max(200).optional(),
      })
      .strict()
      .prefault({}),
    /**
     * Your organisation's own registrable domains (`example-corp.test`), the one list of organisation-owned names: each
     * covers the domain, its apex and every subdomain. The researcher never fetches them (safeguards §5, and
     * it isn't offered while the list is empty); the network floor's start note names a listed host under
     * them that no `sessions.hostKinds` entry classifies (§3: it still counts as multi-tenant). What a
     * session's sandbox reaches stays `sessions.internalHosts`, `docHosts` and the floor. Empty by default.
     * Read at start.
     */
    company: z
      .object({
        domains: z.array(registrableDomain).max(50).default([]),
      })
      .strict()
      .prefault({}),
    /**
     * The quarantined researcher (safeguards §5): web research for group sessions and owner sessions,
     * from people's own words. Its `WebFetch` runs on this machine, inside your organisation's network, so
     * it is offered only once `enabled` is true and `company.domains` names your organisation's own domains
     * (refused, besides `sessions.internalHosts` and the floor's private and credentialed hosts), or
     * `internalNetwork` says there is no such network. Off by default. Read at start.
     */
    research: z
      .object({
        enabled: z.boolean().default(false),
        /**
         * Whether this machine is on an internal network whose names a fetch could reach (an intranet, a
         * VPN). True by default, which fails closed: no research until `company.domains` lists your
         * organisation's own domains. Set it false only for an install with no internal network at all;
         * research is then offered with `company.domains` empty (any domains listed are still refused), and
         * `fushi doctor` says so.
         */
        internalNetwork: z.boolean().default(true),
        /**
         * Deprecated (v0.3.2's name for `company.domains`): still accepted, so a config written for it loads
         * (and a rollback to a release that knew only this name still loads the new one's config), and
         * merged into `company.domains` at load; fushid tells the owner once to move it. Read
         * `company.domains`, never this.
         */
        companyDomains: z.array(registrableDomain).max(50).optional(),
      })
      .strict()
      .prefault({}),
    /** fushid's own log files (T16 Q4): copied to `.1` and emptied past `maxMiB`, `keep` copies. Live. */
    logs: z
      .object({
        maxMiB: z.number().min(1).max(1024).default(10),
        keep: z.int().min(1).max(50).default(5),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  // Old names join the new ones, each list's entries after the new list's, every entry once: the deprecated
  // `research.companyDomains` joins `company.domains`, and `sessions.companyHosts` joins
  // `sessions.internalHosts` (at most INTERNAL_HOSTS_MAX together).
  .transform((c, ctx) => {
    const domains = c.research.companyDomains;
    const hosts = c.sessions.companyHosts;
    const internalHosts =
      hosts === undefined ? c.sessions.internalHosts : [...new Set([...c.sessions.internalHosts, ...hosts])];
    if (internalHosts.length > INTERNAL_HOSTS_MAX) {
      ctx.issues.push({
        code: "custom",
        input: c.sessions,
        path: ["sessions", "internalHosts"],
        message: `at most ${INTERNAL_HOSTS_MAX} hosts in sessions.internalHosts and its old name, sessions.companyHosts, together`,
      });
      return z.NEVER;
    }
    return {
      ...c,
      ...(domains !== undefined
        ? { company: { ...c.company, domains: [...new Set([...c.company.domains, ...domains])] } }
        : {}),
      sessions: { ...c.sessions, internalHosts },
    };
  });

/**
 * The key config.yaml keeps its internal hosts under, as fushid names it to the owner and the blocked-host
 * card writes it: the old `sessions.companyHosts` while the file still has that key, else
 * `sessions.internalHosts`.
 */
export function internalHostsKey(sessions: { companyHosts?: unknown }): "internalHosts" | "companyHosts" {
  return sessions.companyHosts === undefined ? "internalHosts" : "companyHosts";
}

/**
 * The config.yaml keys still under an old name, each read as its new one: fushid's start log and
 * `fushi doctor` say to rename them. (`research.companyDomains` has its own one-time DM.)
 */
export function renamedConfigKeys(c: {
  sessions: { companyHosts?: unknown };
}): Array<{ old: string; now: string }> {
  return internalHostsKey(c.sessions) === "companyHosts"
    ? [{ old: "sessions.companyHosts", now: "sessions.internalHosts" }]
    : [];
}

function envNameList() {
  return z
    .array(z.string().regex(/^[A-Za-z_*][A-Za-z0-9_*]{0,127}$/, "a variable name or a * glob"))
    .max(200)
    .default([]);
}

function validRegex(source: string): boolean {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}
export type PersonaConfig = z.infer<typeof PersonaConfig>;

/**
 * One step of a repo's setup (coordinator walkthrough §2.9, owner decisions 2026-11-17): fushid runs it in a
 * new coding tree before the session starts, outside the session's sandbox but under a write-limited one of
 * its own (src/core/workspace/setup.ts). `install` steps may reach their `hosts` through the runner's host
 * proxy, with dependency install scripts off unless `scripts: on` (set only here, at the terminal); `build`
 * steps run repo code with no network at all.
 */
export const SetupStep = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/, "a step name: lowercase letters, digits, . _ - (up to 40)"),
    /** The argv, run in the tree; never through a shell. */
    command: z.array(z.string().min(1).max(500)).min(1).max(50),
    kind: z.enum(["install", "build"]),
    /**
     * Hosts an `install` step may reach (`internalHosts` patterns), through the host proxy only, whatever
     * their kind: a package registry is multi-tenant, out of every session's sandbox (safeguards §3), so
     * setup steps are how coding sessions get dependencies.
     */
    hosts: hostPatternList(16),
    timeoutMinutes: z.int().min(1).max(60).default(15),
    /** Dependency install scripts for an `install` step: `off` by default. */
    scripts: z.enum(["on", "off"]).default("off"),
  })
  .strict()
  .superRefine((st, ctx) => {
    if (st.kind === "build" && st.hosts.length > 0)
      ctx.addIssue({ code: "custom", path: ["hosts"], message: "a build step gets no network: no hosts" });
    if (st.kind === "build" && st.scripts === "on")
      ctx.addIssue({ code: "custom", path: ["scripts"], message: "scripts is for install steps" });
  });
export type SetupStep = z.infer<typeof SetupStep>;

/** A one-line display text: printable, no newline or other control characters. */
const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, "one line of printable text");

/** A tracked file's path in a repo: relative, `/`-separated, no `.` or `..` segments, no `.git`. */
export const REPO_PATH = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/, "a repo-relative file path")
  .refine(
    (p) => !p.split("/").some((x) => x === "." || x === ".." || x.toLowerCase() === ".git"),
    "no ., .. or .git segments",
  );

export const RepoEntry = z
  .object({
    id: z.string().regex(REPO_ID, "repo id: lowercase letters, digits, . _ -"),
    /**
     * The repo's display name (2026-11-18, walkthrough workspace.md): what chat calls it; the id stays the
     * key everywhere and never changes. Defaults to the id.
     */
    name: oneLine(60).optional(),
    /** What the repo is for, in one line: the only thing besides its id and name a group session sees. */
    purpose: oneLine(200).optional(),
    /**
     * Whether group sessions' code tools may read this repo (default yes, as before). An entry FUSHI writes
     * (a clone or an import from the owner's DM) starts owner-only: `groupRead: false`.
     */
    groupRead: z.boolean().default(true),
    /**
     * For a `remote` that is a local folder FUSHI imported: its device and inode (`<dev>:<ino>`) when the
     * owner approved it. Checked at every registry load: a folder swapped since drops the entry.
     */
    remoteInode: z
      .string()
      .regex(/^\d+:\d+$/, "<device>:<inode>")
      .optional(),
    /**
     * Where FUSHI's own clone (`~/.fushi/repos/<id>`) comes from (walkthrough repo-clones.md §2.1):
     * `git@host:path`, `ssh://…`, `https://…` without a user or password, or an absolute (or `~/`) local
     * repo path. Required for coding; one id per remote.
     */
    remote: z
      .string()
      .min(1)
      .max(500)
      .superRefine((url, ctx) => {
        const why = remoteProblem(url);
        if (why) ctx.addIssue({ code: "custom", message: why });
      })
      .optional(),
    /**
     * The owner's own checkout folder (absolute, or `~/`): never written; the one-time seed of the first
     * clone (Q2), the owner's Claude Code memory folder (`readOwnerMemory`), a write-deny in coding sessions.
     */
    checkout: z.string().min(1).optional(),
    /**
     * The identity this repo's coding commits carry, written into each coding tree's own git config (the
     * session can't change it). Unset: git's global identity (fushid never runs git in the owner's checkout,
     * so it can't use that checkout's own setting).
     */
    commitAs: z
      .object({
        name: z.string().trim().min(1).max(200).optional(),
        email: z.email().max(200),
      })
      .strict()
      .optional(),
    /**
     * Legacy (T12): where the owner's `.git` is. Without `remote`, reads use it as before (`read` only, never
     * fetched); with `remote`, reads use it only until FUSHI's clone is ready.
     */
    gitDir: z.string().min(1).optional(),
    defaultBranch: z.string().min(1).max(200),
    /** Branch names or `*` globs fetched into the clone (default every branch; the default branch always). */
    follow: z
      .array(
        z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9._*][A-Za-z0-9._/*-]*$/, "a branch name or glob")
          .refine((b) => !b.split("/").some((x) => x === "" || x === "." || x === ".."), "no empty, . or .."),
      )
      .max(50)
      .optional(),
    /**
     * Legacy (T12): where a legacy entry's worktrees went, e.g. `<repo>/.worktrees`. Ignored with `remote`:
     * coding trees are always `~/.fushi/worktrees/<id>/`.
     */
    worktreeDir: z.string().min(1).optional(),
    /** Defaults to the persona's ID plus `/`, e.g. `fushi/`. */
    branchPrefix: z.string().regex(BRANCH_PREFIX, "branch prefix: like fushi/").optional(),
    /** Read code only, or coding sessions too. */
    allow: z.enum(["read", "code"]),
    /**
     * Retired (safeguards §2.3, 2026-11-19): coding sessions read only their own places, so never the
     * owner's own Claude Code memory. Still loads, and is ignored (the start log says so).
     */
    readOwnerMemory: z.boolean().default(false),
    /**
     * Its coding sessions read the owner's home, as before safeguards §2.3: only for a toolchain the
     * restriction can't serve. Every `push_branch` and `draft_mr` of theirs then needs the owner's card.
     */
    readsHome: z.boolean().optional(),
    /**
     * The worktree folder's name (T12): `{prefix}` (the branch prefix without its slash) and `{subject}`
     * only; `{prefix}-{subject}` by default (`fushi-<subject>`). The result must stay inside `worktreeDir`.
     */
    worktreeName: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._{}-]+$/, "letters, digits, . _ - and {prefix}, {subject}")
      .refine((t) => t.includes("{subject}"), "must contain {subject}")
      .refine(
        (t) => t.replaceAll("{prefix}", "").replaceAll("{subject}", "").search(/[{}]/) < 0,
        "only {prefix} and {subject}",
      )
      .optional(),
    /**
     * Up to 10 absolute or `~/` paths this repo's build writes outside the worktree (toolchain caches),
     * added to its coding sessions' sandbox writes (T12 G7). Never the home, the runtime home, `~/.ssh`,
     * `~/.claude`, LaunchAgents or another repo (checked at load).
     */
    writable: z.array(z.string().min(1).max(500)).max(10).default([]),
    /**
     * Up to 10 absolute or `~/` paths in the owner's home this repo's coding sessions may read besides their
     * own places (safeguards §2.3): a toolchain installed there (`~/.nvm`, `~/go/pkg/mod`). Never the home,
     * `~/.ssh`, `~/.claude`, all of `~/Library`, the runtime home, another repo, or a folder holding a
     * secret file (checked at load).
     */
    readable: z.array(z.string().min(1).max(500)).max(10).optional(),
    /**
     * Extra hosts this repo's coding sessions may reach, `internalHosts` patterns: their sandbox takes only
     * those `sessions.hostKinds.private` covers (safeguards §3); a package mirror others can publish to is
     * multi-tenant, for the setup steps' `hosts` instead.
     */
    hosts: hostPatternList(32),
    /**
     * The repo's own skills folder, relative to the repo root (e.g. `skills`). A coding session gets a
     * snapshot of it at its base commit, read from git objects, filtered by the lock's `coding/<repo>` list.
     */
    skillsDir: z
      .string()
      .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, "a relative folder path")
      .refine((p) => !p.split("/").some((x) => x === ".." || x === "."), "no . or .. segments")
      .optional(),
    /**
     * The repo's service index (knowledge walkthrough §2.8): the tracked files matching `files` (a glob,
     * repo-relative, YAML or JSON) at the repo's read commit, and the field path in each (`items[].id`)
     * that holds the service names. fushid maps each name to the folder holding its file, and rebuilds the
     * map when the commit moves. Sessions get a hint when a message or a tool call names one, and
     * `service_lookup`.
     */
    services: z
      .object({
        files: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9._*?/{},-]+$/, "a glob of repo-relative paths")
          .refine((p) => !p.startsWith("/") && !p.split("/").some((x) => x === ".."), "relative, no .."),
        name: z.string().min(1).max(200).regex(FIELD_PATH, "a field path like items[].id"),
      })
      .strict()
      .optional(),
    /**
     * The repo's entry docs (knowledge walkthrough §2.8): tracked files served as knowledge docs
     * (`repo/<id>/<path>`), read at the repo's read commit. Owner-only unless an item says
     * `class: group-safe`.
     */
    knowledge: z
      .array(
        z.union([
          REPO_PATH,
          z
            .object({
              path: REPO_PATH,
              class: z.enum(["group-safe", "owner-only"]).default("owner-only"),
              title: oneLine(120).optional(),
            })
            .strict(),
        ]),
      )
      .max(20)
      .refine(
        (l) => new Set(l.map((x) => (typeof x === "string" ? x : x.path))).size === l.length,
        "knowledge paths must be unique",
      )
      .optional(),
    /**
     * Steps fushid runs in a new coding tree before its session starts (at most 5, in order); never
     * re-run automatically. Needs `remote` (clone-layout trees only).
     */
    setup: z
      .array(SetupStep)
      .max(5)
      .refine((l) => new Set(l.map((x) => x.name)).size === l.length, "setup step names must be unique")
      .optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.setup !== undefined && r.setup.length > 0 && r.remote === undefined)
      ctx.addIssue({ code: "custom", path: ["setup"], message: "setup needs `remote` (FUSHI's own clone)" });
    if (r.gitDir === undefined && r.remote === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["remote"],
        message: "a repo needs `remote` (or a legacy `gitDir`)",
      });
    if (r.gitDir === undefined && r.worktreeDir !== undefined && r.remote === undefined)
      ctx.addIssue({ code: "custom", path: ["worktreeDir"], message: "worktreeDir goes with gitDir" });
  });
export type RepoEntry = z.infer<typeof RepoEntry>;

/**
 * Why a `remote` isn't one FUSHI fetches from, or undefined. Credentials never go in a URL (the SSH agent,
 * the Kerberos ticket or the owner's credential helper authenticate); no `ext::`, `file://` or plain HTTP.
 */
export function remoteProblem(url: string): string | undefined {
  if (/\s/.test(url)) return "a remote has no spaces";
  if (url.startsWith("/") || url.startsWith("~/"))
    return url.split("/").includes("..") ? "a local remote path has no .." : undefined;
  if (url.startsWith("https://") || url.startsWith("ssh://")) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return "not a URL";
    }
    if (u.password !== "")
      return "a remote never carries a password: use the SSH agent or a credential helper";
    if (u.protocol === "https:" && u.username !== "")
      return "an https remote never carries a user name or token: use a credential helper";
    if (u.hostname === "" || u.hostname.startsWith("-")) return "a remote needs a host";
    return undefined;
  }
  if (url.includes("://")) return "a remote is git@host:path, ssh://…, https://… or an absolute local path";
  const scp = /^([A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):([^/\\][^\\]*|\/[^\\]+)$/.exec(url);
  if (scp && !scp[3]?.startsWith("-")) return undefined;
  return "a remote is git@host:path, ssh://…, https://… or an absolute local path";
}

/**
 * Whether a remote is a folder on this machine (an absolute or `~/` path, or a `file://` URL): git serves a fetch
 * from it, and receives a push into it, with that repo's own config and hooks, outside any sandbox. Such a
 * repo is never `allow: code` (src/core/workspace/repos.ts), and fushid never pushes to one.
 */
export function isLocalRemote(remote: string | undefined): boolean {
  return (
    remote !== undefined && (remote.startsWith("/") || remote.startsWith("~/") || /^file:/i.test(remote))
  );
}

/** The scheduled fetch of FUSHI's repo clones (repo-clones.md §2.1, Defaults 6). */
export const FetchConfig = z
  .object({
    /** Minutes between a clone's scheduled fetches. */
    everyMinutes: z.int().min(15).max(1440).default(60),
  })
  .strict();
export type FetchConfig = z.infer<typeof FetchConfig>;

export const RepoRegistry = z
  .object({
    fetch: FetchConfig.prefault({}),
    repos: z.array(RepoEntry).default([]),
  })
  .strict()
  .superRefine((reg, ctx) => {
    const seen = new Set<string>();
    const remotes = new Set<string>();
    reg.repos.forEach((r, i) => {
      if (seen.has(r.id))
        ctx.addIssue({ code: "custom", path: ["repos", i, "id"], message: "duplicate repo" });
      seen.add(r.id);
      if (r.remote !== undefined) {
        if (remotes.has(r.remote))
          ctx.addIssue({ code: "custom", path: ["repos", i, "remote"], message: "one id per remote" });
        remotes.add(r.remote);
      }
    });
  });
export type RepoRegistry = z.infer<typeof RepoRegistry>;

/** A repo clone's state (registry `repo_clones`, repo-clones.md §2.7). */
export type CloneState = "waiting" | "cloning" | "ready" | "failed" | "orphaned" | "removing";

/** FUSHI's own clone of a repo with a `remote`, as the registry loaded it. */
export interface RepoClone {
  /** `~/.fushi/repos/<id>`, a bare repo. */
  path: string;
  /** Undefined before Clones made its row. */
  state: CloneState | undefined;
  /** Why it isn't ready: `disk`, the last error, the progress ("41%"). */
  detail?: string;
  /** When its last fetch (or the first clone) succeeded. */
  lastFetchOkAt?: string;
}

/** A repo registry entry after loading: paths absolute, defaults filled, FUSHI's repo memory folder set. */
export interface ResolvedRepo extends RepoEntry {
  /** The display name: `name` as written, or the id. */
  name: string;
  /**
   * Where reads go (the code tools' `{repo}`): FUSHI's clone once it is ready; before that (and for legacy
   * entries) the `gitDir` as written; otherwise the clone's path, which isn't there yet (the Gate refuses).
   */
  gitDir: string;
  /** Coding trees: `~/.fushi/worktrees/<id>/` with a `remote`, the legacy `worktreeDir` without. */
  worktreeDir: string;
  branchPrefix: string;
  /** The folder name template, defaults filled (`{prefix}-{subject}`). */
  worktreeName: string;
  /** FUSHI's memory for this repo: `~/.fushi/personas/<persona>/repos/<repo-id>/memory/`. */
  memoryDir: string;
  /** The owner's checkout: `checkout` as written, or a legacy `gitDir`'s folder. Never written by fushid. */
  checkout?: string;
  /** FUSHI's clone (entries with a `remote`). */
  clone?: RepoClone;
  /** The `gitDir` as written (legacy), absolute. */
  legacyGitDir?: string;
  /**
   * The owner's `.git` that T12's commands name for coding sessions opened before the move (`layout:
   * checkout`, Q5): the legacy `gitDir`, else `<checkout>/.git`.
   */
  ownerGitDir?: string;
  /** The `.git` reads used before the move (`repo_clones.former_git_dir`): eval captures name it (§2.6). */
  formerGitDir?: string;
  /**
   * A `code` entry kept `read` only because it has no ready clone of FUSHI's own: its coding sessions
   * already open in the owner's checkout (`layout: checkout`) finish there (Q5); nothing new starts.
   */
  legacyCode?: boolean;
}
