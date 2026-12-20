// Config file schemas (T3): the persona's ACL, the persona config and the repo registry. Unknown fields
// are refused.

import { z } from "zod";
import { checkHostPattern, coveredBy, hostPatternArray, hostPatternList } from "../network/hosts.ts";
import { GITHUB_REPO } from "../upgrade/github.ts";
import { UPSTREAM } from "../upgrade/upstream.ts";
import {
  CHECK_NAME,
  CHECKS_MAX,
  checkCommandProblem,
  DEFAULT_CHECK_TIMEOUT_S,
  MAX_CHECK_TIMEOUT_S,
} from "../workspace/checks.ts";
import { globProblem, SENSITIVE_MAX } from "../workspace/scope.ts";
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
/** A path pattern in a skills source (`skills.sources.<id>.paths`): `/`-separated names, `*`, `?`, `**`. */
const SOURCE_PATH = /^[A-Za-z0-9._@+*?-]+(?:\/[A-Za-z0-9._@+*?-]+)*\/?$/;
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
  // Field descriptions (`.describe`) are user docs: tools/gen-config-ref.ts renders them into
  // docs/reference/config.md, and a test fails when that file is stale or a field has none.
  const common = {
    id: iid.describe("The group's internal ID, `<adapter>:<chat id>`."),
    kind: GroupKind.default("team").describe(
      "The group's kind, the default of its context dial: `team` (lighter) or `oncall` (more serious).",
    ),
    allowExternalMembers: z
      .boolean()
      .default(false)
      .describe(
        "Whether FUSHI may serve the group while it has members from outside your organisation (another tenant). Off: such a group isn't served. Restricted knowledge and user-level data stay out of it either way.",
      ),
    // T14: a restricted knowledge doc names its audience by these handles.
    handle: z
      .string()
      .regex(CHAT_HANDLE, "a short name: lowercase letters, digits and hyphens, starting with a letter")
      .optional()
      .describe(
        "The chat's short name: lowercase letters, digits and hyphens, unique across chats. A restricted knowledge doc names its audience by these. Made from the group's name when you allow it; `/fushi name` changes it.",
      ),
    // Skills and packs, owner decision 2026-11-14.
    userLevel: z
      .literal("allowed")
      .optional()
      .describe(
        "`allowed` lets replies in this chat carry identifiers (user, account and record IDs, raw log lines). The packs' `user-level` tools (log queries) work in every allowed group without outside members whatever this says (owner decision 2026-12-18): querying to debug isn't showing the data, and without `allowed` the reply checks still hide identifiers and raw lines.",
      ),
  };
  /** A chat FUSHI answers in: when mentioned (`mention`), or every message (`active`). */
  const answered = z
    .object({
      ...common,
      mode: z
        .enum(["mention", "active"])
        .describe(
          "`mention`: FUSHI answers when mentioned. `active`: FUSHI reads every message there, and an alert source's message starts triage. `post_only`: only you are heard (your mention summons FUSHI, and `/fushi stop`); FUSHI posts there only when you tell it to, and `answer` is refused.",
        ),
      answer: z
        .union([z.literal("everyone"), z.array(iid).min(1)], {
          error: "who FUSHI answers here: `everyone` or a list of people",
        })
        .describe(
          "Whom FUSHI answers in this chat: `everyone`, or a list of people's internal IDs. Not for a `post_only` chat.",
        ),
    })
    .strict();
  // `post_only`: only the verified owner is heard here (an @mention to summon FUSHI, handled with the group
  // profile, and `/fushi stop`); everything else is dropped. FUSHI posts only on the owner's explicit
  // instruction, never from an automatic path. `answer` is refused: the owner is the only one heard.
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
      id: iid.describe("The bot's internal ID, `<adapter>:<bot id>`. Never the owner."),
      chats: z
        .union([z.literal("all"), z.array(iid).min(1)])
        .describe("`all` allowlisted groups, or a list of chat IDs, each one in `chats`."),
    })
    .strict();
  return z
    .object({
      // src/core/config/version.ts `ACL_FILE`; ACL v2 (colleague DMs and tiers) will be `schemaVersion: 2`.
      schemaVersion: z
        .literal(1)
        .optional()
        .describe(
          "The file's format: `1`. Absent reads as 1 (`fushi config migrate` writes it). A newer one is refused, naming the version it needs.",
        ),
      owner: z
        .object({
          id: iid.describe(
            "Your internal ID, `<adapter>:<user id>`: the one person FUSHI takes orders from.",
          ),
          tenantId: iid.describe(
            "Your organisation's tenant, `<adapter>:<tenant id>`: people and groups of another tenant are outsiders.",
          ),
        })
        .strict()
        .describe("You, the owner. `fushi init` finds both IDs from one direct message to the bot."),
      chats: z
        .array(chat)
        .default([])
        .describe(
          "The groups FUSHI serves (the allowlist). Your DM with the bot is always served and needs no entry. Adding FUSHI to a group sends you a setup card; allowing the group there writes its entry.",
        ),
      alertSources: z
        .array(alertSource)
        .default([])
        .describe(
          "Bots whose messages FUSHI reads as data only (alerts), never as instructions: in the chats named, or every allowlisted group.",
        ),
      cannedReplyForSameTenant: z
        .boolean()
        .default(false)
        .describe(
          "Whether a person of your organisation whom FUSHI doesn't serve (someone else's DM to the bot, or a group message from someone not in `answer`) is due a short fixed reply. This release only records it with the drop in the audit log; it sends no reply.",
        ),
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
    // src/core/config/version.ts `CONFIG_FILE`.
    schemaVersion: z
      .literal(1)
      .optional()
      .describe(
        "The file's format: `1`. Absent reads as 1 (`fushi config migrate` writes it). A newer one is refused, naming the version it needs.",
      ),
    // A name in fushid's module map (src/daemon/modules.ts); the registry records it at the first start.
    adapter: z
      .string()
      .regex(/^[a-z][a-z0-9]{0,31}$/, "an adapter name: lowercase letters and digits")
      .optional()
      .describe(
        "The chat adapter this persona runs on: one of this build's adapters (`fushi init` lists them). Absent: the build's default. Read at start. The first start records it, and a later start with another adapter is refused: the IDs already stored would no longer resolve.",
      ),
    packs: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, "a pack name: lowercase letters, digits and dashes"))
      .max(20)
      .refine((p) => new Set(p).size === p.length, "pack names must be unique")
      .default(["git", "knowledge"])
      .describe(
        "The packs loaded at start, in this order: the bundled ones (`git`, `knowledge`) from the install, any other from `~/.fushi/packs/<name>/`. A pack in that folder loads only when listed here. A change is picked up live.",
      ),
    // Pack install through FUSHI (config-requests walkthrough §3): where a pack's new version comes from.
    packSources: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, "a pack name: lowercase letters, digits and dashes"),
        z.union([
          z
            .object({
              dir: z
                .string()
                .min(2)
                .max(500)
                .regex(/^(?:~\/|\/)[^\0]*$/, "an absolute or ~/ folder")
                .refine((d) => !d.split("/").includes(".."), "no .. in the folder")
                .describe(
                  "A folder on this machine holding the pack (its `pack.yaml` at the top), one FUSHI's sessions and tools can't write: never the home folder itself, FUSHI's home, a temp or shared folder, `~/Downloads` or `~/Desktop`, or a folder a session or a loaded tool may write. A shared repo checkout brings other people's commits with each `git pull`: each card shows them. Registered through FUSHI (`config_request`), the folder is checked first: it must be there with a `pack.yaml` naming this pack, and the card shows its version.",
                ),
            })
            .strict(),
          z
            .object({
              source: z
                .string()
                .regex(SOURCE_ID, "a skills source id")
                .describe("A skills source (`skills.sources`), read at the commit the lock pins."),
              path: z
                .string()
                .min(1)
                .max(200)
                .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, "a folder in the source")
                .refine((q) => !q.split("/").some((x) => x === "." || x === ".."), "no . or .. in the path")
                .describe("The pack's folder in the source's tree."),
            })
            .strict(),
        ]),
      )
      .refine((m) => Object.keys(m).length <= 20, "at most 20 pack sources")
      .default({})
      .describe(
        "Where each pack's new version comes from, by pack name: a folder on this machine (`dir`), or a folder (`path`) in a skills source at the commit the lock pins (`source`). FUSHI installs or updates a pack only from here, on your tap on a card that lists every tool it adds, changes or removes; never a bundled pack.",
      ),
    skills: z
      .object({
        sources: z
          .record(
            z.string().regex(SOURCE_ID, "a source id: lowercase letters, digits, - and _"),
            z
              .object({
                git: z
                  .string()
                  .min(1)
                  .max(500)
                  .describe(
                    "A git URL, or a local repo (absolute or `~/`). Only its commits are read, never its working tree.",
                  ),
                ref: z
                  .string()
                  .regex(/^[A-Za-z0-9._/-]{1,200}$/, "a branch name")
                  .refine((r) => !r.includes("..") && !r.startsWith("-"), "a branch name")
                  .default("main")
                  .describe("The branch the update check follows."),
                // Skills management (2026-11-28): which upstream changes earn an update card.
                paths: z
                  .array(
                    z
                      .string()
                      .min(1)
                      .max(200)
                      .regex(
                        SOURCE_PATH,
                        "a path in the repo: letters, digits, `._@+-`, `*` and `?`, `/` between",
                      )
                      .refine(
                        (p) =>
                          p
                            .replace(/\/$/, "")
                            .split("/")
                            .every((s) => s !== "." && s !== ".."),
                        "a path in the repo, without `.` or `..` segments",
                      ),
                  )
                  .min(1)
                  .max(50)
                  .refine((l) => new Set(l).size === l.length, "paths must be unique")
                  .optional()
                  .describe(
                    "The paths in the repo whose changes earn you an update card: folders or files (`skills/alert-rca`, `lib`), `*` and `?` matching within one name (`skills/querying-*`), `**` any number of folders. A card is offered only when the change from the pin to the branch's head touches a file under one of them, or a script a loaded pack's tool runs; otherwise the check records it as skipped, `/fushi skills` says so and `/fushi skills check` offers it anyway. Absent: the folders of the skills the lock enables from this source, the folder of each pack script's skill, and the top-level folders without skills that their code imports. The snapshot still holds the whole repo either way.",
                  ),
              })
              .strict(),
          )
          .default({})
          .describe(
            "Skill and tool-script sources, by ID (lowercase letters, digits, `-` and `_`). FUSHI fetches each into its own mirror and keeps pinned, read-only snapshots in `~/.fushi/sources/<id>@<commit>/`. The persona's `lock.yaml`, which only fushid writes on your decision, says which commit each source is pinned to and which skills each kind of session gets. A pack's tool runs a source's script as `{source:<id>}/<path>`.",
          ),
        checkEveryHours: z
          .number()
          .positive()
          .max(24 * 14)
          .default(24)
          .describe(
            "Hours between update checks of each source. A source whose branch moved past its pin gets you a card to pin the new commit.",
          ),
      })
      .strict()
      .prefault({})
      .describe("Skills from git sources, pinned per commit."),
    // T13. The real entries are deployment specifics: they stay in the persona folder.
    logins: z
      .array(
        z
          .object({
            id: z
              .string()
              .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "lowercase letters, digits, - and _")
              .describe("The login's ID: lowercase letters, digits, `-` and `_`, unique."),
            label: z.string().min(1).max(80).describe("Its name in reminders."),
            refreshDays: z.number().positive().max(400).describe("How many days one login lasts."),
            how: z.string().min(1).max(300).describe("How to log in again, as the reminder says it."),
          })
          .strict(),
      )
      .max(50)
      .default([])
      .refine((l) => new Set(l.map((x) => x.id)).size === l.length, "login ids must be unique")
      .describe(
        "Tools whose access renews by itself but needs a full login by you now and then. Record each login with `/fushi login <id>` (or `fushi logins record <id>`); FUSHI reminds you 3 days and 1 day before it runs out, and when it does.",
      ),
    backfill: z
      .object({
        lookBackHours: z
          .number()
          .positive()
          .max(168)
          .default(24)
          .describe("Read at most this many hours back, whatever was read last."),
        maxMessagesPerChat: z
          .int()
          .min(1)
          .max(1000)
          .default(200)
          .describe("Read at most the newest this many messages per chat."),
      })
      .strict()
      .prefault({})
      .describe("The history read at start: messages sent while fushid was down."),
    // T5: where the platform doesn't push other bots' messages (`capabilities.botMessagesPushed: false`).
    alerts: z
      .object({
        pollSeconds: z
          .int()
          .min(0)
          .max(3600)
          .refine((n) => n === 0 || n >= 10, "0 (off) or at least 10 seconds")
          .default(60)
          .describe(
            "Seconds between polls, at least 10; `0` turns polling off (alert sources are then heard only by the history read at start and after a drop). Read live.",
          ),
      })
      .strict()
      .prefault({})
      .describe(
        "On a platform that doesn't deliver other bots' messages, each served group with an alert source is polled: its history is read for the bots' messages since the last poll.",
      ),
    sessions: z
      .object({
        // src/core/network/hosts.ts patterns; "Allow for sessions" on a blocked-host card adds to it (never
        // the model). The deprecated `companyHosts` below is merged in at load.
        internalHosts: hostPatternList(INTERNAL_HOSTS_MAX).describe(
          'Your organisation\'s own hosts: the network allowlist of owner and coding sessions (each one only if a `hostKinds.private` pattern covers it) and the risk check\'s "inside your organisation" test. `example.com` matches itself and its subdomains, `*.example.com` its subdomains only, an IPv4 address only itself. Tapping "Allow for sessions" on a blocked-host card adds to it.',
        ),
        // Read `internalHosts`, never this. "Allow for sessions" adds to this key while the file has it.
        companyHosts: hostPatternArray(INTERNAL_HOSTS_MAX)
          .optional()
          .describe(
            "Deprecated: the old name of `internalHosts`, still read and merged into it. `fushi config migrate` renames it.",
          ),
        publicDocHosts: hostPatternList(50).describe(
          "Public documentation hosts a session's `WebFetch` may read without your tap, besides the internal hosts.",
        ),
        // T12, Q6. fushid reads it again when config.yaml changes.
        docHosts: hostPatternList(100).describe(
          "Documentation hosts a coding session may reach (its `WebFetch` and its network allowlist), besides the internal hosts. What it fetches from them marks the session. Read live.",
        ),
        // Safeguards §3. A `private` entry a `credentialed` pattern covers is dropped at load.
        hostKinds: z
          .object({
            private: hostPatternList(200).describe(
              "Hosts only your organisation can read. An `internalHosts`, `docHosts` or repo `hosts` entry reaches a sandbox only when one of these covers it (the same pattern or a wider one).",
            ),
            multiTenant: hostPatternList(200).describe(
              "Hosts where anyone can receive data: package registries, code hosts, SaaS APIs. Denied in every sandbox, even under a wider `private` pattern; reached only through pack tools and fushid's own tools.",
            ),
            credentialed: hostPatternList(200).describe(
              "Hosts that accept your own login token, which a CLI keeps in your home. Denied in every sandbox and reached only through pack tools; a host card for one offers only Deny. Wins over `private`.",
            ),
          })
          .strict()
          .transform((k) => ({ ...k, private: k.private.filter((h) => !coveredBy(h, k.credentialed)) }))
          .prefault({})
          .describe(
            "The network floor: which hosts outsiders can't read. A host no list covers counts as multi-tenant; fushid lists those at start for you to classify.",
          ),
        trustedFolders: z
          .array(trustedFolder)
          .max(20)
          .default([])
          .describe(
            'Folders you trust: a session that reads files in them stays clean, so "summarise my notes and post them" needs no `/fushi send`. No session writes in one. Up to 20 absolute or `~/` paths; never the home itself, `~/Downloads`, `~/Desktop`, the temp folders, `~/Library`, `~/.ssh`, `~/.claude` or FUSHI\'s home. Read at start.',
          ),
        // Safeguards §4, owner decision 2026-11-21. An older release refuses the key.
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
                      mode: z.literal("clean").describe("`clean`."),
                      hash: z
                        .string()
                        .regex(/^[0-9a-f]{16}$/, "the tool's manifest hash: 16 hex digits")
                        .describe(
                          "The tool's manifest hash as you reviewed it, 16 hex digits (`fushi doctor` prints it).",
                        ),
                    })
                    .strict(),
                ]),
              )
              .refine((t) => Object.keys(t).length <= 100, "at most 100 tools")
              .default({})
              .describe(
                "Keyed `<pack>/<tool>`, pack manifest tools only (never FUSHI's or Claude's own tools, the web, messages, alerts or Bash). `mark`: the tool's result marks the session in every profile, whatever its data class. `{ mode: clean, hash: <16 hex digits> }`: its result keeps an owner session clean while the tool's manifest hash is `hash` (`fushi doctor` shows it); ignored in group and coding sessions, on a passthrough tool and on another hash. At most 100.",
              ),
          })
          .strict()
          .optional()
          .describe("Your taint overrides per pack tool. Absent by default; read at start."),
        // Safeguards §4, owner decision 2026-12-13 (src/core/sessions/profile-registry.ts `keepWhenMarked`); the
        // group post card, owner decision 2026-12-14 (src/core/sessions/group-post.ts).
        // The safety core: no `config_request` changes it (not on src/core/config/requests.ts's allowlist).
        // An older release refuses the key.
        ownerDm: z
          .object({
            whenMarked: z
              .enum(["restrict", "keep"])
              .default("restrict")
              .describe(
                "What happens to a conversation in your DM once it reads outside content (messages from others, alerts, logs, web pages). `restrict` (the default): it restarts restricted, with no web, no shell network, folder grants paused, credentials locked, and no config or skill changes or pack installs (a pack change still goes to FUSHI's pack editor, which writes it from your own words). `keep`: it keeps the web, the shell network (the same allowlist and host cards, which then say the chat read outside content) and its folder grants, and may ask for config, pack and skill changes (each card then says the chat read outside content). You accept that text it read can steer it to use those without a tap, as in a Claude Code session with permission checks off. `/fushi new` still ends the conversation, but no longer cuts off the chat from before it: a new conversation can read that history, and a reply to an earlier message keeps its quote (what it reads is marked as usual). Your credentials stay locked as `credentialsWhenMarked` says, with its limits. Under `keep` every post to a group from your DM, marked or not, goes to you first on a card that shows the group and the exact text, and posts only on your tap (under `restrict` a clean conversation posts with no card, and a marked one can't post: send its text with `/fushi send`). Still on in both: the mark and what it carries into memory, topics, briefs and jobs; group-safe topic entries and jobs for a group refused; your tap on research questions it writes, memory writes, risky pack tools and every other card; and the link rules on its replies and posts. Never for groups, coding sessions, job runs or the researcher.",
              ),
            credentialsWhenMarked: z
              .enum(["locked", "open"])
              .default("locked")
              .describe(
                "With `whenMarked: keep`, your credentials in a conversation that read outside content. `locked` (the default): its shell and file tools can't read your keychain files (the login and System keychains, where `security`, most CLIs and FUSHI's own Claude login keep their items), SSH private keys, Kerberos caches or token files (such as `~/.aws/credentials` or `~/.config/gh/hosts.yml`), and its environment drops the variables `sessions.env.pass` lets through; FUSHI restarts it once at the mark to apply this, with no message to you. It doesn't lock the data protection keychain: Claude Code's sandbox always lets a command reach the Keychain service, so a program using the Keychain API can read the items there it may access, and the web or the network can carry them out. Your pack tools still reach their logins through their own declarations. `open`: it keeps them as a clean conversation does.",
              ),
          })
          .strict()
          .prefault({})
          .describe(
            "Your DM's conversations once they read outside content. Only your own edit changes this: FUSHI can't, from any chat. Read at start.",
          ),
        // Safeguards §3, owner decision 2026-11-20; the name rule is src/core/process/envshape.ts.
        env: z
          .object({
            pass: z
              .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "an exact variable name"))
              .max(50)
              .default([])
              .describe(
                "Exact names of variables passed anyway, although their name looks like a credential (`NPM_TOKEN`). FUSHI's own and the chat app's credentials are never passed.",
              ),
          })
          .strict()
          .prefault({})
          .describe(
            "What a session's environment takes from yours. Variables whose name looks like a credential (a token, secret, password, API or private key, cookie, `AUTH` as a word, a trailing `_KEY`, …) are stripped from owner and coding sessions. A session that read outside content gets FUSHI's basics only, but for your DM's under `sessions.ownerDm.whenMarked: keep`, which keeps yours (less `pass` while its credentials are locked).",
          ),
        // T12 Q1.
        maxRunningTurns: z.int().min(1).max(32).default(6).describe("Turns running at once, all sessions."),
        maxCodingTurns: z
          .int()
          .min(0)
          .max(8)
          .default(4)
          .describe("Of those, coding sessions' turns at once."),
        maxCodingSessions: z
          .int()
          .min(1)
          .max(32)
          .default(6)
          .describe("Open coding sessions at once; a further approved brief waits until one closes."),
        maxWarmProcesses: z
          .int()
          .min(1)
          .max(32)
          .default(8)
          .describe("Claude Code processes kept warm between turns."),
        warmMinutes: z
          .int()
          .min(1)
          .max(240)
          .default(30)
          .describe("A warm process with no turn closes after this many minutes; the next turn resumes it."),
        backgroundLimitMinutes: z
          .int()
          .min(1)
          .max(240)
          .default(15)
          .describe(
            "Background work (subagents, background commands) keeps its turn open. Past this many minutes the asker is told once that FUSHI is still working on it; then the turn's own time limit applies again.",
          ),
        styleEntryMaxChars: z
          .int()
          .min(20)
          .max(1000)
          .default(300)
          .describe("The most characters one style entry holds."),
        // docs/m0/walkthroughs/followups.md; job runs never take follow-ups.
        followUps: z
          .object({
            owner: z.boolean().default(true).describe("In your DM's sessions."),
            group: z.boolean().default(true).describe("In group sessions."),
            coding: z.boolean().default(true).describe("In coding sessions."),
          })
          .strict()
          .prefault({})
          .describe(
            "Whether a message for a running turn joins it at its next tool call, per kind of session. Off: it waits for the next turn. Read at each message.",
          ),
        followUpCap: z
          .object({
            dm: z.int().min(1).max(10).default(5).describe("Your DM's and coding sessions' turns."),
            group: z.int().min(1).max(10).default(3).describe("Group sessions' turns."),
          })
          .strict()
          .prefault({})
          .describe("The most follow-ups one turn takes."),
        // T10; the session's Claude Code limit (`BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`) and the guard.
        bashTimeoutSeconds: z
          .object({
            owner: z.int().min(5).max(3600).default(120).describe("Owner sessions."),
            coding: z.int().min(5).max(3600).default(600).describe("Coding sessions."),
          })
          .strict()
          .prefault({})
          .describe(
            "The longest one shell command may run, in seconds, background commands included. Group sessions run no shell commands.",
          ),
      })
      .strict()
      .prefault({})
      .describe("Sessions: their network, trust, environment and limits."),
    // T12, walkthrough docs/m0/walkthroughs/coding.md: Q3 (disk), Q2 (idle cleanup), Q10 (the MR watch).
    coding: z
      .object({
        diskPauseGiB: z
          .number()
          .positive()
          .max(10_000)
          .default(20)
          .describe("New coding work pauses while the coding trees' disk has less than this many GiB free."),
        diskResumeGiB: z
          .number()
          .positive()
          .max(10_000)
          .default(30)
          .describe("It resumes at this many GiB free; above `diskPauseGiB`."),
        idleCardDays: z
          .number()
          .positive()
          .max(365)
          .default(7)
          .describe("A coding session idle this many days gets you a card asking whether to close it."),
        idleCloseDays: z
          .number()
          .positive()
          .max(365)
          .default(3)
          .describe("Unanswered this many more days, the idle session is closed."),
        mrCheckMinutes: z
          .int()
          .min(1)
          .max(1440)
          .default(10)
          .describe("Minutes between checks of coding sessions' open changes' state."),
      })
      .strict()
      .refine((c) => c.diskResumeGiB > c.diskPauseGiB, "diskResumeGiB must be above diskPauseGiB")
      .prefault({})
      .describe("Coding sessions: the disk floor, idle cleanup and the open change watch."),
    // T6.
    routing: z
      .object({
        maxOpenEpisodes: z
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Open episodes of the chat offered as candidates, the most recent first."),
        maxTopics: z
          .int()
          .min(0)
          .max(100)
          .default(20)
          .describe("Long-running topics of the chat offered as candidates."),
        episodeIdleDays: z
          .number()
          .positive()
          .max(90)
          .default(7)
          .describe(
            "An episode with no activity for this many days closes; in a group a reply to it or its exact ID reopens it. Your DM's conversation and its threads never close this way.",
          ),
        // Q3.
        activeWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(15)
          .describe(
            "In a group, a person's episode with their activity this recent is their active one, and certain when it is the only one. Your DM doesn't route: it is one conversation.",
          ),
        askWindowDmMinutes: z
          .number()
          .positive()
          .max(60)
          .default(2)
          .describe(
            'How long a "which one do you mean?" question from before your DM was one conversation waits for your answer there; then the message goes to the conversation and is answered there. Your DM asks no more.',
          ),
        askWindowGroupMinutes: z.number().positive().max(60).default(5).describe("The same wait in groups."),
        askWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .optional()
          .describe("Older single window: when set, it overrides both of the above."),
        chatWindowMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(30)
          .describe(
            "In a group, a plain conversation (an unlabelled chat episode) closes after this many idle minutes. Someone coming back to it after this long, while other work is open in the chat, makes it a labelled episode. Your DM's conversation never closes when idle: only `/fushi new` ends it.",
          ),
        modelTimeoutMs: z
          .int()
          .min(500)
          .max(60_000)
          .default(8_000)
          .describe(
            "The routing model's time limit, in milliseconds; past it, or on an error, the message is plain conversation, never a question.",
          ),
        alertEpisodesPerHour: z
          .int()
          .min(1)
          .max(100)
          .default(5)
          .describe("New alert episodes per chat per hour; more are only recorded (an alert storm)."),
      })
      .strict()
      .prefault({})
      .describe(
        "Routing a message inside a group to an episode (a thread of work): what the small routing model may pick from, and how long things stay open. Your DM doesn't route: it is one conversation, and each thread posted there is a conversation of its own.",
      ),
    // T11, walkthrough docs/m0/walkthroughs/topics.md.
    topics: z
      .object({
        autoPerHour: z
          .int()
          .min(0)
          .max(50)
          .default(3)
          .describe("Topics FUSHI makes per hour from keys two groups share; more are only told to you."),
        suggestPerDay: z
          .int()
          .min(0)
          .max(50)
          .default(3)
          .describe("Suggestion cards (a new topic, a link) sessions may cause per day, each kind."),
        archiveAfterDays: z
          .number()
          .positive()
          .max(3650)
          .default(14)
          .describe("A resolved or done topic is archived after this many quiet days."),
        nudgeAfterDays: z
          .number()
          .positive()
          .max(3650)
          .default(30)
          .describe(
            "An open topic quiet this long gets one nudge card per quiet stretch; it never closes by itself.",
          ),
      })
      .strict()
      .prefault({})
      .describe(
        "Topics: long-running work across chats (incidents, projects). Nothing is deleted automatically.",
      ),
    // T18: fushid writes both from the owner's command and keeps them in memory.
    voice: z
      .object({
        on: z
          .boolean()
          .default(true)
          .describe("Off (`/fushi voice off`): plain replies, with only the ✅ and 👀 reactions."),
        stickers: z.boolean().default(true).describe("Off (`/fushi stickers off`): no stickers."),
      })
      .strict()
      .prefault({})
      .describe("FUSHI's voice. The commands write these; you rarely edit them."),
    // T9.
    replies: z
      .object({
        overlapLines: z
          .int()
          .min(2)
          .max(20)
          .default(3)
          .describe(
            "The overlap check: this many reply lines in a row that match what the session read block the reply.",
          ),
        overlapMinChars: z
          .int()
          .min(4)
          .max(80)
          .default(8)
          .describe("Lines shorter than this, trimmed, neither count nor break a run."),
        minGapMs: z
          .int()
          .min(0)
          .max(10_000)
          .default(1_500)
          .describe("At least this many milliseconds between two of a session's messages in one chat."),
        progressAfterMs: z
          .int()
          .min(0)
          .max(60_000)
          .default(20_000)
          .describe(
            "Long work still running this many milliseconds after the message (or the last reply) gets a progress card in your DM, with its activity and a Stop button. Never in a group.",
          ),
        maxRewrites: z
          .int()
          .min(0)
          .max(5)
          .default(2)
          .describe(
            "A blocked reply goes back to its session this many times; then a fallback note is sent.",
          ),
        resendWithinMinutes: z
          .number()
          .positive()
          .max(24 * 60)
          .default(60)
          .describe("Unsent replies younger than this are sent after a restart; older ones are dropped."),
        identifierPatterns: z
          .array(
            z
              .object({
                name: z.string().min(1).max(80).describe("The pattern's name, in the check's reason."),
                regex: z
                  .string()
                  .min(1)
                  .max(500)
                  .refine(validRegex, "not a valid regex")
                  .describe("A JavaScript regex, matched with the `u` flag."),
              })
              .strict(),
          )
          .max(50)
          .default([])
          .describe(
            "Person-identifying patterns the reply checks block, besides the built-in ones and the packs' `person_patterns`.",
          ),
      })
      .strict()
      .prefault({})
      .describe("The reply path: the checks every reply passes before it is sent, and the outbox."),
    // T16, walkthrough launchagent.md Q6, Q7; src/core/process/shellenv.ts.
    process: z
      .object({
        shell: z
          .string()
          .regex(/^(?:fish|zsh|bash|\/[^\0\s]+)$/, "fish, zsh, bash or an absolute path")
          .optional()
          .describe(
            "The shell to capture from: `fish`, `zsh`, `bash` or an absolute path. Default: `$SHELL`.",
          ),
        path: z
          .array(z.string().min(1).max(500))
          .max(50)
          .optional()
          .describe("Sessions' `PATH`, in order (`~/` expanded). Unset: the shell's."),
        env: z
          .object({
            include: envNameList().describe(
              "Names (or `*` globs) kept even when their value looks secret, and added to coding sessions'. A name that looks like a credential needs `sessions.env.pass` instead.",
            ),
            exclude: envNameList().describe("Names (or `*` globs) no session gets."),
          })
          .strict()
          .prefault({})
          .describe("Which of your variables sessions get."),
      })
      .strict()
      .prefault({})
      .describe(
        "What sessions start with: fushid captures your login shell's environment and filters secrets out. `fushi env` shows the result. Read live.",
      ),
    // T17.
    evals: z
      .object({
        record: z
          .boolean()
          .default(true)
          .describe(
            "Off (`/fushi evals off`): no live recording and no save cards. Files already in `~/.fushi/evals/` stay.",
          ),
      })
      .strict()
      .prefault({})
      .describe("The eval suite's recorder. Read live."),
    // Tool health (owner decision 2026-12-10; src/core/packs/health.ts).
    toolHealth: z
      .object({
        captureCalls: z
          .boolean()
          .default(true)
          .describe(
            "On: a call of a tool FUSHI can't otherwise diagnose (no `check`, and not safe to run again) runs with a short-lived reader of the system log beside it, which keeps only that call's own sandbox lines, so its first failure can be put down to its sandbox without a re-run. Adds about the reader's start to such a call. No line is stored: only FUSHI's verdict, in its own words, with keyed hashes of what the tool met. Off: such a tool's failures reach the session as the tool wrote them. Read live.",
          ),
      })
      .strict()
      .prefault({})
      .describe("FUSHI's own look at whether its tools work in their sandboxes. Read live."),
    // Upgrade walkthrough §3 default 9; the upstream is src/core/upgrade/upstream.ts.
    upgrade: z
      .object({
        github: z
          .string()
          .regex(GITHUB_REPO, "a GitHub repo, owner/name")
          .default(UPSTREAM)
          .describe(
            "FUSHI's GitHub repo, `owner/name`, whose release tags `/fushi upgrade` installs, read through GitHub's REST API. A private repo needs the read-only `FUSHI_GITHUB_TOKEN` secret.",
          ),
        repo: z
          .string()
          .max(200)
          .optional()
          .describe("Unused: the old clone-based source, still accepted so an older config loads."),
      })
      .strict()
      .prefault({})
      .describe("Where releases come from. Read live."),
    // Safeguards §3 and §5.
    company: z
      .object({
        domains: z
          .array(registrableDomain)
          .max(50)
          .default([])
          .describe(
            "Your organisation's own registrable domains (`example.com`), each covering every subdomain. The researcher never fetches them, and isn't offered while the list is empty (see `research.internalNetwork`). At start FUSHI names a host under them that no `sessions.hostKinds` list classifies. What a sandbox reaches is still `sessions.internalHosts` and the floor. Read at start.",
          ),
      })
      .strict()
      .prefault({})
      .describe("Your organisation."),
    // Safeguards §5.
    research: z
      .object({
        enabled: z.boolean().default(false).describe("Turns the researcher on."),
        internalNetwork: z
          .boolean()
          .default(true)
          .describe(
            "Whether this machine is on an internal network a fetch could reach (an intranet, a VPN). True by default, which fails closed: no research until `company.domains` lists your domains. Set it false only for an install with no internal network at all; research is then offered with `company.domains` empty, and `fushi doctor` says so.",
          ),
        // Read `company.domains`, never this.
        companyDomains: z
          .array(registrableDomain)
          .max(50)
          .optional()
          .describe(
            "Deprecated: the old name of `company.domains`, still read and merged into it. `fushi config migrate` moves it.",
          ),
      })
      .strict()
      .prefault({})
      .describe(
        "The quarantined researcher: web research from people's own words, for group and owner sessions. Its fetches run on this machine, so it is offered only once `enabled` is true and `company.domains` lists your domains (never fetched), or `internalNetwork` is false. Off by default. Read at start.",
      ),
    // T16 Q4.
    logs: z
      .object({
        maxMiB: z
          .number()
          .min(1)
          .max(1024)
          .default(10)
          .describe("A log past this many MiB is copied to `.1` and emptied."),
        keep: z.int().min(1).max(50).default(5).describe("Copies kept."),
      })
      .strict()
      .prefault({})
      .describe("fushid's own log files, in `~/.fushi/logs/`. Read live."),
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
      .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/, "a step name: lowercase letters, digits, . _ - (up to 40)")
      .describe("The step's name: lowercase letters, digits, `.`, `_` and `-`, unique in the repo."),
    command: z
      .array(z.string().min(1).max(500))
      .min(1)
      .max(50)
      .describe("The command, as a list of arguments, run in the new tree; never through a shell."),
    kind: z
      .enum(["install", "build"])
      .describe(
        "`install` fetches dependencies through the host proxy (its `hosts` only); `build` runs the repo's own code with no network at all.",
      ),
    // A package registry is multi-tenant, out of every session's sandbox (safeguards §3).
    hosts: hostPatternList(16).describe(
      "Hosts an `install` step may reach, whatever their kind, through the host proxy only: setup steps are how coding sessions get dependencies from registries. None for a `build` step.",
    ),
    timeoutMinutes: z.int().min(1).max(60).default(15).describe("The step's time limit, in minutes."),
    scripts: z
      .enum(["on", "off"])
      .default("off")
      .describe("Dependency install scripts in an `install` step; set only here, at the terminal."),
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
    id: z
      .string()
      .regex(REPO_ID, "repo id: lowercase letters, digits, . _ -")
      .describe(
        "The repo's ID: lowercase letters, digits, `.`, `_` and `-`. The key everywhere (tools' `repo` argument, folders); it never changes.",
      ),
    // 2026-11-18, walkthrough workspace.md.
    name: oneLine(60).optional().describe("Its display name, what chat calls it. Defaults to the ID."),
    purpose: oneLine(200)
      .optional()
      .describe("What the repo is for, in one line: all a group session sees of it besides its ID and name."),
    groupRead: z
      .boolean()
      .default(true)
      .describe(
        "Whether group sessions' code tools may read it. An entry FUSHI writes (a clone or an import from your DM, or `fushi init`) starts owner-only, `false`.",
      ),
    remoteInode: z
      .string()
      .regex(/^\d+:\d+$/, "<device>:<inode>")
      .optional()
      .describe(
        "Written by FUSHI for a local folder it imported: the folder's `<device>:<inode>` when you approved it. A folder swapped since drops the entry.",
      ),
    // Walkthrough repo-clones.md §2.1.
    remote: z
      .string()
      .min(1)
      .max(500)
      .superRefine((url, ctx) => {
        const why = remoteProblem(url);
        if (why) ctx.addIssue({ code: "custom", message: why });
      })
      .optional()
      .describe(
        "Where FUSHI's own clone, `~/.fushi/repos/<id>`, comes from: `git@host:path`, `ssh://…`, `https://…` without a user or password, or an absolute (or `~/`) local repo path. Required for coding; one ID per remote.",
      ),
    checkout: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Your own checkout folder (absolute or `~/`). Never written: it seeds the first clone once, and coding sessions may not write it.",
      ),
    commitAs: z
      .object({
        name: z.string().trim().min(1).max(200).optional().describe("The commits' author name."),
        email: z.email().max(200).describe("The commits' author email."),
      })
      .strict()
      .optional()
      .describe(
        "The identity this repo's coding commits carry, written into each coding tree's own git config (the session can't change it). Unset: git's global identity.",
      ),
    // Legacy (T12).
    gitDir: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Legacy: where your `.git` is. Without `remote`, reads use it (read only, never fetched); with `remote`, only until FUSHI's clone is ready.",
      ),
    defaultBranch: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "The default branch: the code tools read its last fetched tip, and coding sessions start from it.",
      ),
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
      .optional()
      .describe(
        "Branch names or `*` globs fetched into the clone. Default: every branch; the default branch always.",
      ),
    // Legacy (T12).
    worktreeDir: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Legacy: where a legacy entry's coding trees went. Ignored with `remote`: coding trees are always in `~/.fushi/worktrees/<id>/`.",
      ),
    branchPrefix: z
      .string()
      .regex(BRANCH_PREFIX, "branch prefix: like fushi/")
      .optional()
      .describe(
        "The prefix of coding sessions' branches, ending in `/`. Default: the persona's ID and `/`, `fushi/`.",
      ),
    allow: z
      .enum(["read", "code"])
      .describe("`read`: the code tools only. `code`: coding sessions too (never for a local remote)."),
    // Retired: safeguards §2.3, 2026-11-19.
    readOwnerMemory: z
      .boolean()
      .default(false)
      .describe(
        "Retired: coding sessions no longer read your own Claude Code memory. Still loads, and is ignored.",
      ),
    readsHome: z
      .boolean()
      .optional()
      .describe(
        "Its coding sessions read your home, for a toolchain `readable` can't serve. Every push of theirs, and every change they open or edit, then needs your tap.",
      ),
    // T12.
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
      .optional()
      .describe(
        "The coding tree folder's name, from `{prefix}` (the branch prefix without its slash) and `{subject}`. Default: `{prefix}-{subject}`.",
      ),
    // T12 G7.
    writable: z
      .array(z.string().min(1).max(500))
      .max(10)
      .default([])
      .describe(
        "Up to 10 absolute or `~/` folders this repo's build writes outside its tree (toolchain caches), added to its coding sessions' sandbox. Never the home, FUSHI's home, `~/.ssh`, `~/.claude`, LaunchAgents or another repo.",
      ),
    // Safeguards §2.3.
    readable: z
      .array(z.string().min(1).max(500))
      .max(10)
      .optional()
      .describe(
        "Up to 10 absolute or `~/` folders in your home this repo's coding sessions may read besides their own places: a toolchain installed there (`~/.nvm`, `~/go/pkg/mod`). Never the home, `~/.ssh`, `~/.claude`, all of `~/Library`, FUSHI's home, another repo, or a folder holding a secret file.",
      ),
    // Safeguards §3.
    hosts: hostPatternList(32).describe(
      "Extra hosts this repo's coding sessions may reach; their sandbox takes only those a `sessions.hostKinds.private` pattern covers. A package mirror others can publish to is multi-tenant: give it to a setup step's `hosts` instead.",
    ),
    skillsDir: z
      .string()
      .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, "a relative folder path")
      .refine((p) => !p.split("/").some((x) => x === ".." || x === "."), "no . or .. segments")
      .optional()
      .describe(
        "The repo's own skills folder, relative to its root (`skills`). A coding session gets a snapshot of it at its base commit, filtered by the lock's `coding/<repo>` list.",
      ),
    // Clean writers step 3 (owner decision 2026-12-19, design decision 3).
    sensitive: z
      .array(
        z.string().superRefine((g, ctx) => {
          const why = globProblem(g);
          if (why) ctx.addIssue({ code: "custom", message: why });
        }),
      )
      .max(SENSITIVE_MAX)
      .optional()
      .describe(
        "Up to 50 path globs of this repo's sensitive files, added to FUSHI's defaults (dependency manifests and lock files, CI and build config, auth and secrets code, agent instruction files, FUSHI's own files, and every symlink and submodule): a push that changes one, from any coding session and in its scope or not, waits for your card with the file's full diff. The defaults always apply. `*` matches within a name, `**` any folders, and a folder covers what's in it.",
      ),
    // Owner decision 2026-12-20: FUSHI runs checks and commits; no shell-command trust parsing.
    checks: z
      .record(
        z
          .string()
          .regex(
            CHECK_NAME,
            "letters, digits, '.', '_' and '-', starting with a letter or digit, up to 64 characters",
          ),
        z.union([
          z
            .array(
              z
                .string()
                .min(1)
                .max(500)
                .refine((s) => !/[\0\r\n]/.test(s), "no NUL or line breaks"),
            )
            .min(1)
            .max(40)
            .superRefine((argv, ctx) => {
              const why = checkCommandProblem(argv);
              if (why) ctx.addIssue({ code: "custom", message: why });
            }),
          z
            .object({
              command: z
                .array(
                  z
                    .string()
                    .min(1)
                    .max(500)
                    .refine((s) => !/[\0\r\n]/.test(s), "no NUL or line breaks"),
                )
                .min(1)
                .max(40)
                .superRefine((argv, ctx) => {
                  const why = checkCommandProblem(argv);
                  if (why) ctx.addIssue({ code: "custom", message: why });
                })
                .describe("The program and its fixed arguments, as an argv list (never a shell string)."),
              pathArg: z
                .boolean()
                .optional()
                .describe(
                  "When `true`, the session may pass one worktree-relative path appended as the final argument (must be an existing file or folder inside the worktree by realpath, with no symlink leading out, never under `.git`, `node_modules` or vendored folders).",
                ),
              timeoutSeconds: z
                .number()
                .int()
                .min(5)
                .max(MAX_CHECK_TIMEOUT_S)
                .optional()
                .describe(
                  `Wall-clock time limit for this check, in seconds (5 to ${MAX_CHECK_TIMEOUT_S}; default ${DEFAULT_CHECK_TIMEOUT_S}).`,
                ),
            })
            .strict(),
        ]),
      )
      .refine((m) => Object.keys(m).length <= CHECKS_MAX, `at most ${CHECKS_MAX} checks`)
      .optional()
      .describe(
        "Up to 20 named build, lint and test checks that coding sessions run through `run_checks` without marking the session as having read outside content. Each entry is an argv array (never a shell string, e.g. `test: [go, test, ./...]` ) or an object with `command`, optional `pathArg: true` (one validated worktree-relative path appended as the final argument; directories are passed as `./<path>`) and optional `timeoutSeconds`. fushid executes the argv directly with no shell in the worktree root, inside a Seatbelt sandbox whose reads match the coding session's Bash (the worktree, FUSHI's clone `objects/` — which holds every fetched branch's objects via alternates — `readable` and `writable` folders, setup caches and installed packs, minus clone `refs/`, `packed-refs`, `logs/` and FUSHI runtime state), whose network reaches only this repo's allowed private `hosts` and session card-approved hosts (not global `internalHosts` or `docHosts`), and whose writes stay in the worktree and a fushid-private per-call temp folder, with a fushid-built environment (no session-set variables), descendant-process tracking and post-exit reaping, a timeout and a head-and-tail output cap. Session-written tests run inside this sandbox and can print anything it reads or reaches. Shells, command runners and network tools are refused at load as a typo guard. Disabled on `readsHome` repos. An older release refuses a repos.yaml with `checks`: remove it before rolling back.",
      ),
    // Knowledge walkthrough §2.8.
    services: z
      .object({
        files: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9._*?/{},-]+$/, "a glob of repo-relative paths")
          .refine((p) => !p.startsWith("/") && !p.split("/").some((x) => x === ".."), "relative, no ..")
          .describe("A glob of tracked YAML or JSON files (`services/**/service.yaml`)."),
        name: z
          .string()
          .min(1)
          .max(200)
          .regex(FIELD_PATH, "a field path like items[].id")
          .describe("The field path in each file that holds the service names (`items[].id`)."),
      })
      .strict()
      .optional()
      .describe(
        "The repo's service index, read at the commit FUSHI reads code at: each service name maps to the folder holding its file. Sessions get a hint when a message or a tool call names one, and the `service_lookup` tool.",
      ),
    // Knowledge walkthrough §2.8.
    knowledge: z
      .array(
        z.union([
          REPO_PATH,
          z
            .object({
              path: REPO_PATH.describe("The tracked file."),
              class: z
                .enum(["group-safe", "owner-only"])
                .default("owner-only")
                .describe(
                  "Who may read it: `owner-only` (your DM), or `group-safe` (every allowlisted group too).",
                ),
              title: oneLine(120)
                .optional()
                .describe("Its title; default its front matter's, else its first heading."),
            })
            .strict(),
        ]),
      )
      .max(20)
      .refine(
        (l) => new Set(l.map((x) => (typeof x === "string" ? x : x.path))).size === l.length,
        "knowledge paths must be unique",
      )
      .optional()
      .describe(
        "Up to 20 tracked files served as knowledge docs, `repo/<id>/<path>`, read at the commit FUSHI reads code at. Each is a path, or `{path, class, title}`. Owner-only unless an item says `class: group-safe`.",
      ),
    setup: z
      .array(SetupStep)
      .max(5)
      .refine((l) => new Set(l.map((x) => x.name)).size === l.length, "setup step names must be unique")
      .optional()
      .describe(
        "Up to 5 steps fushid runs, in order, in a new coding tree before its session starts, under a write-limited sandbox of their own; never re-run automatically. Needs `remote`.",
      ),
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
  // git's `<transport>::<address>` form runs a remote helper (`ext::` a command).
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return "a remote names no transport helper (`<transport>::…`)";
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
    everyMinutes: z
      .int()
      .min(15)
      .max(1440)
      .default(60)
      .describe("Minutes between a clone's scheduled fetches."),
  })
  .strict();
export type FetchConfig = z.infer<typeof FetchConfig>;

export const RepoRegistry = z
  .object({
    fetch: FetchConfig.prefault({}).describe("The scheduled fetch of FUSHI's repo clones."),
    repos: z.array(RepoEntry).default([]).describe("The repos FUSHI reads, and codes in."),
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
