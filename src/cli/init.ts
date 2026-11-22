// `fushi init` (genericity plan §5.2, PR 15): sets a persona up from nothing, one step at a time. It checks
// the machine, shows where the runtime home is, sets up the chat adapter (its app's credentials stored in
// the secrets file and checked with one read-only call), finds the owner's ID from one DM to the bot,
// explains chats, optionally adds repos, picks the packs, shows the config.yaml, acl.yaml (and repos.yaml)
// it would write and writes them, then runs `fushi install`. Steps:
//
//   preflight  Node, the platform, a sandbox that really runs (a FAIL stops init), git, pnpm, Claude Code and
//              FUSHI's own login, ffmpeg and resvg (optional), free disk
//   persona    the runtime home and the persona; which files exist already, and whether to keep them
//   adapter    the chat adapter from the module map, its guide and permissions, its settings stored with
//              the secret store's own writer (a credential typed with echo off), checked read only
//   owner      the owner's ID and tenant: a code sent to the bot in a DM (the platform verifies the sender),
//              or typed
//   chats      none: the owner's DM needs no entry, groups are allowed from the setup card later
//   repos      optional: repos FUSHI may read (read only, owner-only, as the DM's clone card adds them)
//   packs      the packs loaded at start (the bundled ones by default)
//   review     the files, new in full and changed as a diff; written on a yes, each existing one backed up
//              beside it first; then checked as `fushid --check` checks them
//   install    `fushi install`: the LaunchAgent and the shim, the only step that writes outside the home
//
// Idempotent: a full re-run finds the files and offers to keep each (`--yes` keeps them); a file whose new
// text is the old one is never written, so a re-run with the same answers changes nothing and leaves no
// backup. `--step <name>` re-runs one step (and the review of the files it feeds). `--yes` asks nothing:
// answers come from `--from <answers.yaml>` and the defaults. A credential is never in that file, never an
// argument and never printed: it's read with echo off, or one line on stdin.
import { randomInt } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import type { AdapterModule, AdapterSetting, ChatAdapter } from "../core/adapter/contract.ts";
import { findResvg } from "../core/adapter/imagetool.ts";
import { MemoryAdapterStore } from "../core/adapter/store.ts";
import { checkInternalId } from "../core/config/ids.ts";
import { ConfigError, loadConfig, type Paths, resolvePaths } from "../core/config/load.ts";
import { backupName, unifiedDiff, upgradeGuard, withSchemaVersion } from "../core/config/migrate.ts";
import { aclSchema, PersonaConfig, RepoEntry, RepoRegistry } from "../core/config/schema.ts";
import { ACL_FILE, CONFIG_FILE, type VersionedFile, versionProblem } from "../core/config/version.ts";
import { writeFileAtomic } from "../core/config/write.ts";
import { SANDBOX_EXEC } from "../core/manifests/sandbox.ts";
import { BUNDLED_PACKS } from "../core/packs/load.ts";
import { spawnProcess } from "../core/process/spawn.ts";
import { loadSecrets, type Secrets, SecretsError, writeSecret } from "../core/secrets/file.ts";
import { findFfmpeg } from "../core/stickers/frames.ts";
import { GIB, statfsFree } from "../core/workspace/disk.ts";
import type { Args } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { Exit, tilde } from "./format.ts";
import type { InitDeps, InitSystem } from "./initdeps.ts";
import { answer as fushidAnswers, install } from "./install.ts";

export const STEPS = [
  "preflight",
  "persona",
  "adapter",
  "owner",
  "chats",
  "repos",
  "packs",
  "review",
  "install",
] as const;
export type StepName = (typeof STEPS)[number];

const LOOKUP_MS = 5 * 60_000;
const VERIFY_MS = 30_000;
/** What a release's deploy wants free (tools/deploy-live.sh, FUSHI_MIN_FREE_GIB). */
const MIN_FREE_GIB = 5;
const FORMAT = { flowCollectionPadding: false, lineWidth: 0 } as const;

// ─── the answers file ─────────────────────────────────────────────────────────

const Answers = z
  .object({
    /** Must be this release's one persona when given. */
    persona: z.string().optional(),
    adapter: z.string().optional(),
    /** The adapter's settings that aren't credentials, by their secrets-file name. */
    values: z.record(z.string(), z.string()).optional(),
    /** `false` skips the read-only credentials check. */
    verify: z.boolean().optional(),
    owner: z
      .union([z.literal("lookup"), z.object({ id: z.string().min(1), tenantId: z.string().min(1) }).strict()])
      .optional(),
    repos: z
      .array(
        z
          .object({
            id: z.string(),
            remote: z.string(),
            defaultBranch: z.string().default("main"),
            name: z.string().optional(),
            purpose: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    packs: z.array(z.string()).optional(),
    /** `false` leaves the install step for later. */
    install: z.boolean().optional(),
  })
  .strict();
type Answers = z.infer<typeof Answers>;

function readAnswers(file: string): Answers {
  let raw: unknown;
  try {
    raw = parseDocument(readFileSync(file, "utf8")).toJS();
  } catch (err) {
    throw new Exit(2, `--from ${file}: ${(err as Error).message}`);
  }
  const r = Answers.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Exit(2, `--from ${file}: ${i ? `${i.path.join(".") || "(top)"}: ${i.message}` : "invalid"}`);
  }
  return r.data;
}

// ─── the files ────────────────────────────────────────────────────────────────

type FileKey = "config" | "acl" | "repos";

interface Owner {
  id: string;
  tenantId: string;
}

interface Existing {
  /** The text on disk; undefined when there is no file. */
  text?: string;
  /** Parsed and valid (defaults filled); undefined when absent or invalid. */
  parsed?: unknown;
  /** Why it doesn't load, when it doesn't. */
  problem?: string;
}

function readExisting(file: string, schema: z.ZodType, version?: VersionedFile): Existing {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  let raw: unknown;
  try {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) return { text, problem: `it isn't valid YAML: ${doc.errors[0]?.message}` };
    raw = doc.toJS() ?? {};
  } catch (err) {
    return { text, problem: (err as Error).message };
  }
  const problem = version ? versionProblem(raw, version) : undefined;
  if (problem) return { text, problem };
  const r = schema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    return { text, problem: i ? `${i.path.join(".")}: ${i.message}` : "invalid" };
  }
  return { text, parsed: r.data };
}

/** A file as review would leave it. */
interface Planned {
  key: FileKey;
  name: string;
  file: string;
  before?: string;
  after: string;
}

const CONFIG_HEAD = `# FUSHI persona config, written by \`fushi init\`. fushid reads it live. Every key not set here has a default;
# docs/reference/config.md says what each does.
`;

function newConfig(adapter: string, packs: readonly string[]): string {
  return `${CONFIG_HEAD}schemaVersion: 1

# The chat adapter this persona runs on. The registry records it at the first start.
adapter: ${adapter}

# The packs loaded at start, in this order: the bundled ones (${[...BUNDLED_PACKS].join(", ")}) or ~/.fushi/packs/<name>/.
packs: [${packs.join(", ")}]

# The network floor (docs/runbook.md, "Host kinds"): a session's sandbox reaches only hosts outsiders can't
# read. List your organisation's own hosts, then classify each one. A host no list covers counts as
# multi-tenant, and every sandbox denies it.
# sessions:
#   internalHosts: [wiki.example.com]
#   hostKinds:
#     private: [wiki.example.com]          # read only inside your organisation
#     multiTenant: [registry.example.com]  # registries, code hosts, SaaS APIs where others can receive data
#     credentialed: [api.example.com]      # APIs that accept your own login token
`;
}

function newAcl(owner: Owner): string {
  return `# Who FUSHI answers, written by \`fushi init\`. fushid reads it live; a bad edit keeps the last good one.
# Your DM with the bot is always served and needs no entry. Add FUSHI to a group and it sends you a setup
# card; allowing the group there writes its entry under \`chats\`.
schemaVersion: 1
owner:
  id: ${JSON.stringify(owner.id)}
  tenantId: ${JSON.stringify(owner.tenantId)}
chats: []
`;
}

const REPOS_HEAD = `# The repos FUSHI reads, written by \`fushi init\`. FUSHI clones each \`remote\` into ~/.fushi/repos/<id>.
# Entries start read only and owner-only: \`groupRead: true\` lets group sessions read one, \`allow: code\`
# gives it coding sessions. Ask FUSHI in your DM to add more.
`;

type RepoAdd = z.infer<typeof RepoEntry>;

function repoNode(r: RepoAdd): Record<string, unknown> {
  return {
    id: r.id,
    ...(r.name !== undefined ? { name: r.name } : {}),
    ...(r.purpose !== undefined ? { purpose: r.purpose } : {}),
    remote: r.remote,
    defaultBranch: r.defaultBranch,
    allow: "read",
    groupRead: false,
  };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `text` with `schemaVersion: 1`, then each `[path, value]` set (only where it differs): a scalar keeps its
 * node, so its quoting and comments stay; anything else is a new node.
 */
function editTop(text: string, sets: ReadonlyArray<[string[], unknown, { flow?: boolean }?]>): string {
  let out = withSchemaVersion(text);
  const doc = parseDocument(out);
  let changed = false;
  for (const [path, value, o] of sets) {
    const node = doc.getIn(path, true);
    const was = isScalar(node) ? node.value : (node as { toJSON?: () => unknown } | undefined)?.toJSON?.();
    if (sameJson(was, value)) continue;
    if (isScalar(node) && typeof value !== "object") node.value = value;
    else doc.setIn(path, doc.createNode(value, o?.flow ? { flow: true } : {}));
    changed = true;
  }
  if (changed) out = doc.toString(FORMAT);
  return out;
}

// ─── the run ──────────────────────────────────────────────────────────────────

interface CheckLine {
  level: "ok" | "warn" | "FAIL";
  name: string;
  detail: string;
}

class Run {
  readonly ctx: Ctx;
  readonly deps: InitDeps;
  readonly paths: Paths;
  readonly yes: boolean;
  readonly only: StepName | undefined;
  readonly answers: Answers;
  /** FUSHI_HOME was set: no older `~/fushi` home is looked for. */
  readonly override: boolean;
  /** Files the steps so far feed (review renders these). */
  readonly touched = new Set<FileKey>();
  /** Files kept as they are (a full run's keep question). */
  readonly keep = new Set<FileKey>();
  existing: Record<FileKey, Existing>;
  adapter: string | undefined;
  owner: Owner | undefined;
  packs: string[] | undefined;
  readonly repos: RepoAdd[] = [];

  constructor(
    ctx: Ctx,
    deps: InitDeps,
    paths: Paths,
    o: { yes: boolean; only?: StepName; answers: Answers; override: boolean },
  ) {
    this.ctx = ctx;
    this.deps = deps;
    this.paths = paths;
    this.yes = o.yes;
    this.only = o.only;
    this.answers = o.answers;
    this.override = o.override;
    this.existing = this.readAll();
  }

  get io() {
    return this.ctx.io;
  }

  readAll(): Record<FileKey, Existing> {
    const adapters = Object.keys(this.deps.modules.adapters);
    return {
      config: readExisting(this.paths.personaConfigFile, PersonaConfig, CONFIG_FILE),
      acl: readExisting(this.paths.aclFile, aclSchema(adapters), ACL_FILE),
      repos: readExisting(this.paths.reposFile, RepoRegistry),
    };
  }

  /** One answer: the terminal's, or with --yes the default (none: a usage error naming what's missing). */
  async ask(question: string, def: string | undefined, missing: string): Promise<string> {
    if (this.yes) {
      if (def === undefined) throw new Exit(2, `${missing}: no answer. Give it in --from <answers.yaml>.`);
      return def;
    }
    this.needTerminal();
    const a = await this.io.ask(def === undefined || def === "" ? `${question} ` : `${question} [${def}] `);
    if (a === undefined) throw stopped();
    const t = a.trim();
    return t === "" ? (def ?? "") : t;
  }

  /** Yes or no; with --yes, `yesAnswer`. */
  async confirm(question: string, def: boolean, yesAnswer = def): Promise<boolean> {
    if (this.yes) return yesAnswer;
    this.needTerminal();
    const a = await this.io.ask(`${question} ${def ? "[Y/n]" : "[y/N]"} `);
    if (a === undefined) throw stopped();
    const t = a.trim().toLowerCase();
    if (t === "") return def;
    return t === "y" || t === "yes";
  }

  needTerminal(): void {
    if (!this.io.interactive)
      throw new Exit(
        2,
        "fushi init asks questions, and there's no terminal to ask on: pass --yes (with --from <answers.yaml> for the answers).",
      );
  }

  say(line = ""): void {
    this.io.out(line);
  }

  heading(n: number, title: string): void {
    this.say("");
    this.say(this.only ? `${title}` : `[${n}/${STEPS.length}] ${title}`);
  }

  module(): AdapterModule {
    const name = this.adapterName();
    const m = Object.hasOwn(this.deps.modules.adapters, name) ? this.deps.modules.adapters[name] : undefined;
    if (!m)
      throw new Exit(
        1,
        `The adapter "${name}" isn't in this build (known: ${this.adapterNames().join(", ")}).`,
      );
    return m;
  }

  adapterNames(): string[] {
    return Object.keys(this.deps.modules.adapters);
  }

  /** The adapter chosen in this run, else config.yaml's, else the map's default. */
  adapterName(): string {
    const fromConfig = (this.existing.config.parsed as PersonaConfig | undefined)?.adapter;
    const names = this.adapterNames();
    const name = this.adapter ?? fromConfig ?? this.deps.modules.defaultAdapter ?? names[0];
    if (name === undefined) throw new Exit(1, "This build has no chat adapter.");
    return name;
  }

  existingOwner(): Owner | undefined {
    const acl = this.existing.acl.parsed as { owner?: Owner } | undefined;
    return acl?.owner;
  }

  existingPacks(): string[] | undefined {
    const c = this.existing.config.parsed as PersonaConfig | undefined;
    return c && this.existing.config.text !== undefined ? [...c.packs] : undefined;
  }
}

function stopped(): Exit {
  return new Exit(1, "Stopped. What was written so far stays; run fushi init again to go on.");
}

// ─── steps ────────────────────────────────────────────────────────────────────

async function preflight(r: Run): Promise<void> {
  const sys = r.deps.system;
  const lines: CheckLine[] = [];
  const [major, minor] = sys.nodeVersion.split(".").map(Number);
  lines.push(
    major === 26 && (minor ?? 0) >= 11
      ? { level: "ok", name: "node", detail: `v${sys.nodeVersion}` }
      : {
          level: "FAIL",
          name: "node",
          detail: `v${sys.nodeVersion}; FUSHI runs on Node 26.11 or a later 26 (.node-version)`,
        },
  );
  if (sys.platform !== "darwin") {
    lines.push({
      level: "FAIL",
      name: "platform",
      detail: `${sys.platform}: the LaunchAgent and the Seatbelt sandbox FUSHI runs its tools in are macOS's`,
    });
  } else {
    lines.push({ level: "ok", name: "platform", detail: "macOS" });
    // A sandbox that really runs: a profile that allows everything, around /usr/bin/true.
    const s = await sys.run([SANDBOX_EXEC, "-p", "(version 1)(allow default)", "/usr/bin/true"], {
      timeoutMs: 10_000,
    });
    lines.push(
      s.code === 0
        ? { level: "ok", name: "sandbox", detail: `${SANDBOX_EXEC} runs a sandboxed command` }
        : {
            level: "FAIL",
            name: "sandbox",
            detail: `${SANDBOX_EXEC} didn't run a sandboxed command (${(s.stderr || s.stdout).trim().slice(0, 200) || `exit ${s.code}`}); FUSHI won't run its tools without it`,
          },
    );
  }
  const git = sys.find("git");
  lines.push(
    git
      ? { level: "ok", name: "git", detail: tilde(git) }
      : {
          level: "FAIL",
          name: "git",
          detail: "not found: FUSHI's code tools and repo clones need it (xcode-select --install)",
        },
  );
  // A FAIL stops here, before anything (FUSHI's Claude folder below) is made.
  if (lines.some((l) => l.level === "FAIL")) {
    for (const l of lines) r.say(`${l.level.padEnd(4)} ${l.name}: ${l.detail}`);
    throw new Exit(1, "Fix the FAIL lines above, then run fushi init again. Nothing was written.");
  }
  const pnpm = sys.find("pnpm");
  lines.push(
    pnpm
      ? { level: "ok", name: "pnpm", detail: tilde(pnpm) }
      : {
          level: "warn",
          name: "pnpm",
          detail: "not found: a release's deploy installs its dependencies with it",
        },
  );
  const claude = sys.find("claude");
  if (!claude)
    lines.push({
      level: "warn",
      name: "Claude Code",
      detail: `not found: install it, then log in to FUSHI's own folder: CLAUDE_CONFIG_DIR=${tilde(r.paths.claudeConfigDir)} claude, then /login`,
    });
  else {
    // FUSHI's own config folder, kept apart from yours: one login there.
    mkdirSync(r.paths.home, { recursive: true, mode: 0o700 });
    mkdirSync(r.paths.claudeConfigDir, { recursive: true, mode: 0o700 });
    const st = await sys.run([claude, "auth", "status", "--json"], {
      set: { CLAUDE_CONFIG_DIR: r.paths.claudeConfigDir },
      timeoutMs: 30_000,
    });
    let loggedIn: boolean | undefined;
    try {
      loggedIn = (JSON.parse(st.stdout) as { loggedIn?: unknown }).loggedIn === true;
    } catch {
      loggedIn = undefined;
    }
    lines.push(
      loggedIn
        ? {
            level: "ok",
            name: "Claude Code",
            detail: `logged in, in FUSHI's own folder ${tilde(r.paths.claudeConfigDir)}`,
          }
        : {
            level: "warn",
            name: "Claude Code",
            detail: `${loggedIn === false ? "not logged in to" : "couldn't read the login of"} FUSHI's own folder: run CLAUDE_CONFIG_DIR=${tilde(r.paths.claudeConfigDir)} claude, then /login (FUSHI can't answer until then)`,
          },
    );
  }
  const ffmpeg = sys.find("ffmpeg");
  lines.push(
    ffmpeg
      ? { level: "ok", name: "ffmpeg", detail: tilde(ffmpeg) }
      : {
          level: "warn",
          name: "ffmpeg",
          detail: "optional, not found: animated stickers from others are skipped (brew install ffmpeg)",
        },
  );
  const resvg = sys.find("resvg");
  lines.push(
    resvg
      ? { level: "ok", name: "resvg", detail: tilde(resvg) }
      : {
          level: "warn",
          name: "resvg",
          detail: "optional, not found: SVG images can't be sent (brew install resvg)",
        },
  );
  const free = sys.freeBytes(r.paths.home);
  if (free !== undefined)
    lines.push(
      free >= MIN_FREE_GIB * GIB
        ? { level: "ok", name: "disk", detail: `${(free / GIB).toFixed(0)} GiB free` }
        : {
            level: "warn",
            name: "disk",
            detail: `${(free / GIB).toFixed(1)} GiB free; a release's deploy wants ${MIN_FREE_GIB} GiB`,
          },
    );
  for (const l of lines) r.say(`${l.level.padEnd(4)} ${l.name}: ${l.detail}`);
  const warns = lines.filter((l) => l.level === "warn").length;
  if (warns > 0)
    r.say(`${warns} warning${warns === 1 ? "" : "s"}: init goes on; fix them before FUSHI needs them.`);
}

async function persona(r: Run): Promise<void> {
  const p = r.paths;
  const want = r.answers.persona;
  if (want !== undefined && want !== p.persona)
    throw new Exit(
      2,
      `persona: this release runs one persona, "${p.persona}"; "${want}" isn't one fushid would read.`,
    );
  r.say(`Runtime home: ${tilde(p.home)}${r.override ? " (FUSHI_HOME)" : " (FUSHI_HOME moves it)"}`);
  r.say(`Persona: ${p.persona} (this release runs one persona; its files are in ${tilde(p.personaDir)})`);
  const old = join(homedir(), "fushi");
  if (!r.override && !existsSync(p.personaDir) && existsSync(join(old, "personas")))
    throw new Exit(
      1,
      `There's an older home at ${tilde(old)}: fushi install moves it to ${tilde(p.home)}. Run it first, then fushi init --step review.`,
    );
  if (existsSync(p.home) && !statSync(p.home).isDirectory())
    throw new Exit(1, `${tilde(p.home)} isn't a folder.`);
  const files: Array<[FileKey, string]> = [
    ["config", p.personaConfigFile],
    ["acl", p.aclFile],
    ["repos", p.reposFile],
  ];
  const found = files.filter(([k]) => r.existing[k].text !== undefined);
  if (found.length === 0) {
    r.say("No config files yet: this run writes them.");
    return;
  }
  for (const [k, file] of found) {
    const e = r.existing[k];
    if (e.problem?.includes("newer than this FUSHI reads"))
      throw new Exit(1, `${e.problem}. Nothing written.`);
    if (e.problem) {
      r.say(`${tilde(file)} doesn't load: ${e.problem}. It gets a backup and is written again below.`);
      continue;
    }
    // Only a full run asks: `--step` re-runs a step on purpose.
    if (r.only !== undefined) continue;
    const keep = await r.confirm(`${tilde(file)} exists: keep it as it is?`, true);
    if (keep) r.keep.add(k);
    r.say(keep ? `Keeping ${tilde(file)}.` : `${tilde(file)} gets a backup before it changes.`);
  }
}

async function adapterStep(r: Run): Promise<void> {
  const names = r.adapterNames();
  const configured = (r.existing.config.parsed as PersonaConfig | undefined)?.adapter;
  if (r.keep.has("config")) r.say(`Adapter: ${r.adapterName()} (config.yaml kept)`);
  else {
    const def = r.answers.adapter ?? configured ?? r.deps.modules.defaultAdapter ?? names[0];
    let pick = def;
    if (names.length > 1 || (def !== undefined && !names.includes(def)))
      pick = await r.ask(`Chat adapter (${names.join(", ")}):`, def, "adapter");
    if (pick === undefined || !names.includes(pick))
      throw new Exit(2, `adapter: "${pick ?? ""}" isn't in this build (known: ${names.join(", ")}).`);
    r.adapter = pick;
    r.touched.add("config");
    r.say(`Adapter: ${pick}${names.length === 1 ? " (the only one in this build)" : ""}`);
  }
  const m = r.module();
  const init = m.init;
  if (init) {
    r.say("");
    r.say(`Make the ${init.title} app:`);
    for (const l of init.guide()) r.say(`  ${l}`);
    const scopes = init.scopes();
    if (scopes.length > 0) {
      r.say("Permissions FUSHI uses besides those:");
      for (const s of scopes) r.say(`  ${s.name}: ${s.why}`);
    }
    r.say("");
  }
  const settings: readonly AdapterSetting[] =
    init?.settings() ?? m.requiredSecrets.map((name) => ({ name, label: name, hidden: true }));
  let stored: Secrets;
  try {
    stored = loadSecrets(r.paths.secretsDir, r.paths.secretsFile) ?? new Map();
  } catch (err) {
    if (err instanceof SecretsError) throw new Exit(1, `The secrets file can't be read: ${err.message}`);
    throw err;
  }
  const given = r.answers.values ?? {};
  for (const s of settings)
    if (s.hidden && Object.hasOwn(given, s.name))
      throw new Exit(
        2,
        `--from: ${s.name} is a credential: it never goes in a file of answers. It's read with echo off (or one line on stdin).`,
      );
  for (const name of Object.keys(given))
    if (!settings.some((s) => s.name === name))
      throw new Exit(
        2,
        `--from: values.${name} isn't a setting of ${m.name} (${settings.map((s) => s.name).join(", ")}).`,
      );
  const values = new Map<string, string>();
  for (const s of settings) {
    const current = stored.get(s.name);
    const v = await settingValue(r, s, current, given[s.name]);
    if (v !== undefined) values.set(s.name, v);
  }
  const missing = m.requiredSecrets.filter((n) => !values.get(n));
  if (missing.length > 0) throw new Exit(1, `No value for ${missing.join(", ")}: nothing stored.`);
  if (init?.verify && r.answers.verify !== false) {
    r.say("Checking the credentials with one read-only call…");
    const v = await init.verify(values, { timeoutMs: r.deps.verifyMs });
    if (v.ok) r.say(`The credentials work${v.bot ? `: the bot is "${v.bot}"` : ""}.`);
    else {
      r.say(`The credentials didn't work: ${v.reason}`);
      if (!(await r.confirm("Store them anyway?", false, false)))
        throw new Exit(1, "Nothing stored. Check the app's credentials, then run fushi init --step adapter.");
    }
  }
  const changed = [...values].filter(([k, v]) => stored.get(k) !== v);
  for (const [name, value] of changed) writeSecret(r.paths.secretsDir, r.paths.secretsFile, name, value);
  r.say(
    changed.length > 0
      ? `Stored ${changed.map(([k]) => k).join(", ")} in ${tilde(r.paths.secretsFile)} (owner-only; fushid reads it live).`
      : `The secrets in ${tilde(r.paths.secretsFile)} are unchanged.`,
  );
}

/** One setting's value: kept, typed (a credential with echo off), or from the answers file. */
async function settingValue(
  r: Run,
  s: AdapterSetting,
  current: string | undefined,
  answered: string | undefined,
): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    let v: string | undefined;
    if (s.hidden) {
      if (current !== undefined && (await r.confirm(`${s.name} is set: keep it?`, true))) return current;
      const raw = await r.io.secret(`${s.label} for ${s.name} (typing is hidden):`);
      v = raw?.trim();
      if (raw === undefined && !r.yes && r.io.interactive) throw stopped();
    } else {
      const def = answered ?? current ?? (s.optional ? "" : undefined);
      const label = s.optional && s.emptyMeans ? `${s.label}, empty for ${s.emptyMeans}:` : `${s.label}:`;
      v = await r.ask(label, def, `values.${s.name}`);
    }
    if (v === undefined || v === "") {
      if (s.optional) return current;
      if (r.yes || !r.io.interactive || attempt >= 2) throw new Exit(1, `No ${s.name}: nothing stored.`);
      r.say(`${s.name} is needed.`);
      continue;
    }
    const problem = s.check?.(v);
    if (!problem) return v;
    if (r.yes || !r.io.interactive || attempt >= 2)
      throw new Exit(1, `${s.name}: ${problem}. Nothing stored.`);
    r.say(`${s.name}: ${problem}. Again:`);
  }
}

async function ownerStep(r: Run): Promise<void> {
  if (r.keep.has("acl")) {
    r.owner = r.existingOwner();
    r.say("Owner: as acl.yaml says (kept).");
    return;
  }
  r.touched.add("acl");
  const m = r.module();
  const names = r.adapterNames();
  const valid = (id: string, what: string): string => {
    const c = checkInternalId(id, names);
    if (!c.ok) throw new Exit(2, `${what}: ${c.reason}`);
    if (c.adapter !== m.name)
      throw new Exit(2, `${what}: "${id}" is a ${c.adapter} ID; this persona runs on ${m.name}`);
    return id;
  };
  const was = r.existingOwner();
  const a = r.answers.owner;
  if (a !== undefined && a !== "lookup") {
    r.owner = { id: valid(a.id, "owner.id"), tenantId: valid(a.tenantId, "owner.tenantId") };
    r.say(`Owner: ${r.owner.id} (tenant ${r.owner.tenantId}), from --from.`);
    return;
  }
  if (was) r.say(`acl.yaml names ${was.id} (tenant ${was.tenantId}) as the owner now.`);
  const lookup =
    a === "lookup" ||
    (!r.yes &&
      (await r.confirm("Find your ID from one direct message you send the bot?", was === undefined)));
  if (lookup) {
    const found = await lookupOwner(r, m);
    if (found) {
      const who = found.name ? `${found.name} (${found.id})` : found.id;
      if (
        await r.confirm(
          `The DM came from ${who}, tenant ${found.tenantId}. Is that you, the owner?`,
          true,
          true,
        )
      ) {
        r.owner = { id: found.id, tenantId: found.tenantId };
        r.say(`Owner: ${r.owner.id} (tenant ${r.owner.tenantId}).`);
        return;
      }
    } else if (r.yes) throw new Exit(1, "No owner found: no DM with the code arrived. Nothing written.");
  }
  if (r.yes) {
    if (!was)
      throw new Exit(
        2,
        "owner: no answer. Give `owner: {id, tenantId}` or `owner: lookup` in --from <answers.yaml>.",
      );
    r.owner = was;
    r.say(`Owner: ${was.id} (kept).`);
    return;
  }
  const id = await r.ask(`Your user ID, as ${m.name}:<id>:`, was?.id, "owner.id");
  const tenantId = await r.ask(
    `Your organisation's tenant ID, as ${m.name}:<id>:`,
    was?.tenantId,
    "owner.tenantId",
  );
  r.owner = { id: valid(id, "owner"), tenantId: valid(tenantId, "tenant") };
  r.say(`Owner: ${r.owner.id} (tenant ${r.owner.tenantId}).`);
}

/**
 * The adapter connected with the stored secrets, waiting for a DM that carries a one-time code: the sender is
 * the one the platform verified, never what the message says. Undefined when none arrived in time.
 */
async function lookupOwner(
  r: Run,
  m: AdapterModule,
): Promise<{ id: string; tenantId: string; name?: string } | undefined> {
  let secrets: Secrets | undefined;
  try {
    secrets = loadSecrets(r.paths.secretsDir, r.paths.secretsFile);
  } catch (err) {
    if (!(err instanceof SecretsError)) throw err;
    r.say(`The secrets file can't be read: ${err.message}`);
    return undefined;
  }
  const missing = m.requiredSecrets.filter((n) => !secrets?.get(n));
  if (!secrets || missing.length > 0) {
    r.say(`The lookup needs ${missing.join(", ")} first (fushi init --step adapter).`);
    return undefined;
  }
  if (await fushidAnswers(r.paths.socketFile, r.ctx.env.version))
    r.say(
      "fushid is running and holds the chat connection, so the DM may reach it instead: fushi shutdown first if nothing arrives.",
    );
  const values = [...secrets.values()].filter((v) => v.length >= 4);
  const redact = (s: string) => values.reduce((t, v) => t.split(v).join("[redacted]"), s);
  const code = r.deps.code();
  let found: ((o: { id: string; tenantId: string; name?: string }) => void) | undefined;
  const arrived = new Promise<{ id: string; tenantId: string; name?: string }>((resolve) => {
    found = resolve;
  });
  let adapter: ChatAdapter;
  try {
    adapter = m.create({
      secrets,
      store: new MemoryAdapterStore(),
      sink: (e) => {
        if (e.type !== "message" || e.chatKind !== "dm" || e.senderKind !== "user" || !e.text.includes(code))
          return;
        found?.({ id: e.senderId, tenantId: e.tenantId, ...(e.senderName ? { name: e.senderName } : {}) });
      },
      link: { connected: () => {}, disconnected: () => {} },
      log: () => {},
    });
    await adapter.start();
  } catch (err) {
    r.say(`The adapter couldn't connect: ${redact((err as Error).message)}`);
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const minutes = Math.max(1, Math.round(r.deps.lookupMs / 60_000));
    r.say(`Connected. Within ${minutes} min, send the bot a direct message with this code: ${code}`);
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), r.deps.lookupMs);
    });
    const got = await Promise.race([arrived, timeout, r.io.interrupted().then(() => undefined)]);
    if (!got) r.say("No DM with the code arrived.");
    return got;
  } finally {
    clearTimeout(timer);
    await adapter.stop();
  }
}

async function chatsStep(r: Run): Promise<void> {
  if (r.keep.has("acl")) {
    r.say("Chats: as acl.yaml says (kept).");
    return;
  }
  r.touched.add("acl");
  r.say("Your DM with the bot is always served: it needs no entry.");
  r.say(
    "Groups: none for now. Add FUSHI to a group and it sends you a setup card; allowing the group there adds it to acl.yaml.",
  );
  const chats = (r.existing.acl.parsed as { chats?: unknown[] } | undefined)?.chats ?? [];
  if (chats.length > 0)
    r.say(`acl.yaml's ${chats.length} chat${chats.length === 1 ? "" : "s"} stay as they are.`);
}

async function reposStep(r: Run): Promise<void> {
  if (r.keep.has("repos")) {
    r.say("Repos: as repos.yaml says (kept).");
    return;
  }
  const have = new Set(((r.existing.repos.parsed as RepoRegistry | undefined)?.repos ?? []).map((x) => x.id));
  const add = (raw: unknown): boolean => {
    const p = RepoEntry.safeParse({ ...(raw as object), allow: "read", groupRead: false });
    if (!p.success) {
      const i = p.error.issues[0];
      throw new Exit(2, `repo: ${i ? `${i.path.join(".")}: ${i.message}` : "invalid"}`);
    }
    if (have.has(p.data.id) || r.repos.some((x) => x.id === p.data.id)) {
      r.say(`Repo ${p.data.id} is in repos.yaml already: left as it is.`);
      return false;
    }
    r.repos.push(p.data);
    r.say(`Repo ${p.data.id}: ${p.data.remote} (${p.data.defaultBranch}), read only, owner-only.`);
    return true;
  };
  if (r.answers.repos) for (const x of r.answers.repos) add(x);
  else if (!r.yes) {
    while (
      await r.confirm(r.repos.length === 0 ? "Add a repo FUSHI may read?" : "Add another repo?", false)
    ) {
      const id = await r.ask("Its ID (lowercase letters, digits, . _ -):", undefined, "repo id");
      const remote = await r.ask(
        "Where FUSHI clones it from (git@host:path, https://… or a local path):",
        undefined,
        "repo remote",
      );
      const defaultBranch = await r.ask("Its default branch:", "main", "repo branch");
      try {
        add({ id, remote, defaultBranch });
      } catch (err) {
        if (!(err instanceof Exit)) throw err;
        r.say(err.lines.join(" "));
      }
    }
  }
  if (r.repos.length > 0) r.touched.add("repos");
  else r.say("Repos: none added. Ask FUSHI in your DM to clone one any time.");
}

function availablePacks(home: string): { bundled: string[]; installed: string[] } {
  const installed: string[] = [];
  const dir = join(home, "packs");
  try {
    for (const name of readdirSync(dir).sort())
      if (!BUNDLED_PACKS.has(name) && existsSync(join(dir, name, "pack.yaml"))) installed.push(name);
  } catch {}
  return { bundled: [...BUNDLED_PACKS], installed };
}

async function packsStep(r: Run): Promise<void> {
  if (r.keep.has("config")) {
    r.say(`Packs: ${(r.existingPacks() ?? []).join(", ") || "none"} (config.yaml kept).`);
    return;
  }
  r.touched.add("config");
  const { bundled, installed } = availablePacks(r.paths.home);
  const known = new Set([...bundled, ...installed]);
  r.say(
    `Bundled packs: ${bundled.join(", ")}. In ${tilde(join(r.paths.home, "packs"))}: ${installed.join(", ") || "none"}.`,
  );
  const def = r.answers.packs ?? r.existingPacks() ?? (PersonaConfig.parse({}).packs as string[]);
  for (let attempt = 0; ; attempt++) {
    const text = r.answers.packs
      ? def.join(", ")
      : await r.ask("Packs to load, in order:", def.join(", "), "packs");
    const packs = text.split(/[\s,]+/).filter((x) => x !== "");
    const unknown = packs.filter((p) => !known.has(p));
    const valid = PersonaConfig.safeParse({ packs });
    if (unknown.length === 0 && valid.success) {
      r.packs = packs;
      r.say(`Packs: ${packs.join(", ") || "none"}.`);
      return;
    }
    const why =
      unknown.length > 0
        ? `not found: ${unknown.join(", ")} (bundled, or a folder with a pack.yaml in ${tilde(join(r.paths.home, "packs"))})`
        : (valid.error?.issues[0]?.message ?? "invalid");
    if (r.yes || r.answers.packs || !r.io.interactive || attempt >= 2) throw new Exit(2, `packs: ${why}`);
    r.say(`Packs: ${why}. Again:`);
  }
}

/** What review would write, per file it renders. */
function plan(r: Run, all: boolean): Planned[] {
  const out: Planned[] = [];
  const want = (k: FileKey) =>
    (all ? k !== "repos" || r.repos.length > 0 : r.touched.has(k)) && !r.keep.has(k);
  if (want("config")) {
    const before = r.existing.config.text;
    const adapter = r.adapterName();
    const packs = r.packs ?? r.existingPacks() ?? (PersonaConfig.parse({}).packs as string[]);
    const sets: Array<[string[], unknown, { flow?: boolean }?]> = [[["adapter"], adapter]];
    if (r.packs) sets.push([["packs"], packs, { flow: true }]);
    // A file that isn't a YAML mapping is written afresh (its backup keeps it); any other is edited in place.
    const after =
      before === undefined || before.trim() === "" || !isMapText(before)
        ? newConfig(adapter, packs)
        : editTop(before, sets);
    out.push({
      key: "config",
      name: "config.yaml",
      file: r.paths.personaConfigFile,
      ...(before !== undefined ? { before } : {}),
      after,
    });
  }
  if (want("acl")) {
    const before = r.existing.acl.text;
    const owner = r.owner ?? r.existingOwner();
    if (!owner) throw new Exit(1, "acl.yaml needs the owner: run fushi init --step owner.");
    const after =
      before === undefined || before.trim() === "" || !isMapText(before)
        ? newAcl(owner)
        : editTop(before, [
            [["owner", "id"], owner.id],
            [["owner", "tenantId"], owner.tenantId],
          ]);
    out.push({
      key: "acl",
      name: "acl.yaml",
      file: r.paths.aclFile,
      ...(before !== undefined ? { before } : {}),
      after,
    });
  }
  if (want("repos") && r.repos.length > 0) {
    const before = r.existing.repos.text;
    let after: string;
    if (before === undefined || before.trim() === "") {
      const doc = parseDocument("repos: []\n");
      doc.set("repos", doc.createNode(r.repos.map(repoNode)));
      after = `${REPOS_HEAD}${doc.toString(FORMAT)}`;
    } else {
      const doc = parseDocument(before);
      const seq = doc.get("repos");
      if (isSeq(seq)) for (const x of r.repos) seq.items.push(doc.createNode(repoNode(x)));
      else doc.set("repos", doc.createNode(r.repos.map(repoNode)));
      after = doc.toString(FORMAT);
    }
    out.push({
      key: "repos",
      name: "repos.yaml",
      file: r.paths.reposFile,
      ...(before !== undefined ? { before } : {}),
      after,
    });
  }
  return out;
}

function isMapText(text: string): boolean {
  try {
    const doc = parseDocument(text);
    return doc.errors.length === 0 && (doc.contents === null || isMap(doc.contents));
  } catch {
    return false;
  }
}

/** Why a planned file wouldn't load, as fushid reads it; undefined when it would. */
function invalid(r: Run, p: Planned): string | undefined {
  const adapters = r.adapterNames();
  const [schema, version]: [z.ZodType, VersionedFile | undefined] =
    p.key === "config"
      ? [PersonaConfig, CONFIG_FILE]
      : p.key === "acl"
        ? [aclSchema(adapters), ACL_FILE]
        : [RepoRegistry, undefined];
  let raw: unknown;
  try {
    const doc = parseDocument(p.after);
    if (doc.errors.length > 0) return doc.errors[0]?.message;
    raw = doc.toJS() ?? {};
  } catch (err) {
    return (err as Error).message;
  }
  const v = version ? versionProblem(raw, version) : undefined;
  if (v) return v;
  const res = schema.safeParse(raw);
  if (!res.success) {
    const i = res.error.issues[0];
    return i ? `${i.path.join(".")}: ${i.message}` : "invalid";
  }
  if (p.key === "config") {
    const a = (res.data as PersonaConfig).adapter;
    if (a !== undefined && !adapters.includes(a)) return `adapter "${a}" isn't in this build`;
  }
  return undefined;
}

async function review(r: Run, all: boolean): Promise<void> {
  const planned = plan(r, all);
  const changes = planned.filter((p) => p.before !== p.after);
  for (const p of planned) {
    if (p.before === p.after) {
      r.say(`${p.name}: unchanged (${tilde(p.file)}).`);
      continue;
    }
    const why = invalid(r, p);
    if (why) throw new Exit(1, `${p.name} wouldn't load: ${why}. Nothing written.`);
    if (p.before === undefined) {
      r.say(`${p.name}, new (${tilde(p.file)}):`);
      for (const l of p.after.trimEnd().split("\n")) r.say(`  ${l}`);
    } else {
      r.say(`${p.name} changes (${tilde(p.file)}):`);
      for (const l of unifiedDiff(p.before, p.after, tilde(p.file), `${tilde(p.file)} (new)`))
        r.say(`  ${l}`);
    }
  }
  if (changes.length === 0) {
    r.say("Nothing to write.");
    return;
  }
  const guard = changes.some((p) => p.key !== "repos") ? upgradeGuard(r.paths.home) : undefined;
  if (guard) throw new Exit(1, `Not now: ${guard}. Nothing written.`);
  const backedUp = changes.some((p) => p.before !== undefined);
  const ok = await r.confirm(
    `Write ${changes.map((p) => p.name).join(", ")}?${backedUp ? " Each existing one gets a backup beside it first." : ""}`,
    true,
    true,
  );
  if (!ok) throw new Exit(1, "Nothing written.");
  mkdirSync(r.paths.home, { recursive: true, mode: 0o700 });
  mkdirSync(r.paths.personaDir, { recursive: true, mode: 0o700 });
  const now = r.io.now();
  for (const p of changes) {
    let mode = 0o600;
    if (p.before !== undefined) {
      if (readFileSync(p.file, "utf8") !== p.before)
        throw new Exit(1, `${p.name} changed while init ran: nothing written. Run it again.`);
      mode = statSync(p.file).mode & 0o777;
      const backup = backupFor(p.file, now);
      writeFileAtomicNew(backup, p.before, mode);
      writeFileAtomic(p.file, p.after, mode);
      r.say(`Wrote ${tilde(p.file)}; the old one is ${tilde(backup)}.`);
    } else {
      writeFileAtomic(p.file, p.after, mode);
      r.say(`Wrote ${tilde(p.file)}.`);
    }
  }
  r.existing = r.readAll();
  // As `fushid --check` reads them (src/daemon/config.ts): the ACL, config.yaml, repos.yaml.
  try {
    const loaded = loadConfig(r.paths, { adapters: r.adapterNames() });
    r.say(
      `Checked as fushid --check reads them: config ok (persona ${r.paths.persona}, ${loaded.acl.chats.length} chats, ${loaded.repos.repos.length} repos).`,
    );
  } catch (err) {
    if (err instanceof ConfigError)
      throw new Exit(1, `fushid --check would refuse the files: ${err.message}`);
    throw err;
  }
}

/** `<file>.pre-init-<UTC>.bak`, never over another file. */
function backupFor(file: string, now: Date): string {
  const base = backupName(file, now).replace(/\.pre-migrate-/, ".pre-init-");
  let b = base;
  for (let i = 1; existsSync(b); i++) b = base.replace(/\.bak$/, `-${i}.bak`);
  return b;
}

/** A new file with exactly these bytes and mode; refuses to replace one. */
function writeFileAtomicNew(file: string, text: string, mode: number): void {
  if (existsSync(file)) throw new Exit(1, `${tilde(file)} exists: nothing written.`);
  writeFileAtomic(file, text, mode);
}

async function installStep(r: Run): Promise<number> {
  if (r.answers.install === false) {
    r.say("Install: left for later. Run fushi init --step install (or fushi install) when ready.");
    return 0;
  }
  const current = join(r.paths.appDir, "current", "src", "daemon", "main.ts");
  if (!existsSync(current)) {
    r.say(
      `No release is deployed at ${tilde(join(r.paths.appDir, "current"))} yet. Deploy one (tools/deploy-live.sh <tag>), then run fushi init --step install.`,
    );
    return 0;
  }
  if (
    r.only === undefined &&
    !(await r.confirm(
      "Install the LaunchAgent now (fushi install)? It's the only step that writes outside the home.",
      true,
      true,
    ))
  ) {
    r.say("Install: left for later. Run fushi init --step install when ready.");
    return 0;
  }
  return r.deps.install(r.yes);
}

// ─── the command ──────────────────────────────────────────────────────────────

/** The real machine. */
export function realInitSystem(): InitSystem {
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter).filter((d) => d.startsWith("/")),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    join(homedir(), ".local", "bin"),
  ];
  const executable = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    find: (program) => {
      if (program === "ffmpeg") return findFfmpeg();
      if (program === "resvg") return findResvg();
      for (const d of dirs) if (executable(join(d, program))) return join(d, program);
      return undefined;
    },
    run: async (argv, o = {}) => {
      const res = await spawnProcess(argv, {
        env: { kind: "allowlist" },
        secrets: new Map(),
        ...(o.set ? { set: o.set } : {}),
        timeoutMs: o.timeoutMs ?? 30_000,
        capture: { bytes: 262_144 },
      });
      return { code: res.exitCode, stdout: res.stdout.text, stderr: res.stderr.text || (res.error ?? "") };
    },
    freeBytes: statfsFree,
  };
}

async function defaultDeps(ctx: Ctx, given: Partial<InitDeps> | undefined): Promise<InitDeps> {
  // The module map only when needed: it loads every adapter and the runtime.
  const modules = given?.modules ?? (await import("../daemon/modules.ts")).BUILT_IN;
  return {
    modules,
    system: given?.system ?? realInitSystem(),
    install:
      given?.install ??
      ((yes) => install(ctx, { pos: [], flags: new Set(yes ? ["--yes"] : []), values: new Map() })),
    code: given?.code ?? (() => `fushi-${String(randomInt(0, 1_000_000)).padStart(6, "0")}`),
    lookupMs: given?.lookupMs ?? LOOKUP_MS,
    verifyMs: given?.verifyMs ?? VERIFY_MS,
  };
}

export async function init(ctx: Ctx, a: Args): Promise<number> {
  const rt = ctx.env.runtime;
  if (!rt) throw new Exit(1, "fushi init: no runtime home to set up");
  const step = a.values.get("--step");
  if (step !== undefined && !(STEPS as readonly string[]).includes(step))
    throw new Exit(2, `--step: one of ${STEPS.join(", ")}`);
  const from = a.values.get("--from");
  const answers = from !== undefined ? readAnswers(from) : {};
  const deps = await defaultDeps(ctx, ctx.env.init);
  const paths = resolvePaths(rt.home, rt.persona);
  const only = step as StepName | undefined;
  const r = new Run(ctx, deps, paths, {
    yes: a.flags.has("--yes"),
    ...(only ? { only } : {}),
    answers,
    override: rt.override !== undefined,
  });
  const titles: Record<StepName, string> = {
    preflight: "This machine",
    persona: "Home and persona",
    adapter: "The chat app",
    owner: "You, the owner",
    chats: "Chats",
    repos: "Repos",
    packs: "Packs",
    review: "The files",
    install: "Install",
  };
  const runStep = async (s: StepName): Promise<number | undefined> => {
    r.heading(STEPS.indexOf(s) + 1, titles[s]);
    switch (s) {
      case "preflight":
        return void (await preflight(r));
      case "persona":
        return void (await persona(r));
      case "adapter":
        return void (await adapterStep(r));
      case "owner":
        return void (await ownerStep(r));
      case "chats":
        return void (await chatsStep(r));
      case "repos":
        return void (await reposStep(r));
      case "packs":
        return void (await packsStep(r));
      case "review":
        return void (await review(r, r.only === "review"));
      case "install":
        return installStep(r);
    }
  };
  if (only) {
    const code = await runStep(only);
    if (only !== "preflight" && only !== "persona" && only !== "review" && only !== "install") {
      // The step's files, shown and written.
      r.heading(STEPS.indexOf("review") + 1, titles.review);
      await review(r, false);
    }
    return code ?? 0;
  }
  for (const s of STEPS) {
    const code = await runStep(s);
    if (code !== undefined && code !== 0) return code;
  }
  r.say("");
  r.say("Set up. fushi doctor checks it; fushi status shows fushid.");
  return 0;
}
