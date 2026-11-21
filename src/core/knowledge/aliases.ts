// Enum arguments that take aliases (skills walkthrough §4c): the mapping files, read like repo-referenced
// knowledge (§2.8, ./reporead.ts): the tracked file at its repo's read commit, from git objects only, never
// a working tree. Each manifest argument with `aliases` gets a table compiled from its file (the pure part
// is src/core/manifests/aliases.ts); the tables are rebuilt when a repo's read commit moves (looked up at
// most every 5 s, before an aliased tool's call, and on the daemon's knowledge tick). A missing repo or
// file, or one that doesn't parse, makes that argument's aliases unavailable (the enum still takes its
// values) and the owner hears once; so do the mapping's problems, an alias naming two values among them.
// Once per distinct content, across restarts (../audit/once.ts): the read commit moving with the same
// problems says nothing again; a file that reads clean clears it, so its return is told again. A `skip`
// entry the file doesn't have is only logged: a stale skip is harmless.
import { parse } from "yaml";
import { memoryNotices, type OnceNotices, withoutCommit } from "../audit/once.ts";
import type { ResolvedRepo } from "../config/schema.ts";
import {
  type AliasTableState,
  type ArgAliases,
  aliasKey,
  aliasSource,
  compileAliases,
} from "../manifests/aliases.ts";
import type { EnumAliases, EnumArgSpec } from "../manifests/args.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import { type RepoGit, readCommit, readTracked } from "./reporead.ts";

const MAX_FILE_BYTES = 512 * 1024;
const short = (c: string) => c.slice(0, 12);

type AliasedArg = EnumArgSpec & { aliases: EnumAliases };

export interface AliasIndexOptions {
  git: RepoGit;
  repos: () => readonly ResolvedRepo[];
  /** The loaded manifests: their enum arguments with `aliases` name the files to read. */
  tools: () => readonly ToolSpec[];
  /** Tells the owner, once per state: a mapping unavailable, a mapping's problems. */
  notify?: (line: string) => void;
  /** What the owner was told, by slot (default: this process only); fushid keeps it in the registry. */
  notices?: OnceNotices;
  log?: (message: string) => void;
  /** How long a repo's read commit is used before it is looked up again (default 5 s). */
  commitTtlMs?: number;
}

type SourceState =
  | { key: string; ok: true; commit: string; data: unknown }
  | { key: string; ok: false; why: string; commit?: string };

interface Use {
  tool: string;
  name: string;
  arg: AliasedArg;
}

/** The aliases of every manifest argument that declares them, kept at each repo's read commit. */
export class AliasIndex implements ArgAliases {
  readonly #o: AliasIndexOptions;
  readonly #commits = new Map<string, { commit: string | undefined; at: number; gitDir: string }>();
  readonly #sources = new Map<string, SourceState>();
  readonly #tables = new Map<string, { sourceKey: string; state: AliasTableState }>();
  readonly #notices: OnceNotices;
  #running: Promise<void> | undefined;

  constructor(o: AliasIndexOptions) {
    this.#o = o;
    this.#notices = o.notices ?? memoryNotices();
  }

  /** The table of an argument, or why its aliases can't be used now. */
  table(arg: AliasedArg): AliasTableState {
    return (
      this.#tables.get(aliasKey(arg))?.state ?? {
        unavailable: "not read yet",
        source: aliasSource(arg.aliases),
      }
    );
  }

  /** Re-reads each mapping whose repo's read commit moved; `force` looks the commits up now. */
  refresh(force = false): Promise<void> {
    if (this.#running) return this.#running;
    this.#running = this.#refresh(force).finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #refresh(force: boolean): Promise<void> {
    const uses: Use[] = [];
    for (const t of this.#o.tools())
      for (const [name, arg] of Object.entries(t.args))
        if (arg.type === "enum" && arg.aliases)
          uses.push({ tool: t.name, name, arg: { ...arg, aliases: arg.aliases } });
    const sources = new Map<string, EnumAliases["from"]>();
    for (const u of uses) sources.set(aliasSource(u.arg.aliases), u.arg.aliases.from);
    for (const [src, from] of sources) {
      const state = await this.#read(from, force);
      this.#sources.set(src, state);
      const users = [
        ...new Set(
          uses.filter((u) => aliasSource(u.arg.aliases) === src).map((u) => `${u.tool}'s \`${u.name}\``),
        ),
      ];
      if (state.ok) this.#notices.clear(`alias-source:${src}`);
      else
        this.#tell(
          `alias-source:${src}`,
          withoutCommit(state.why, state.commit),
          `Aliases from ${src} are unavailable (${state.why}): ${users.join(", ")} ${users.length > 1 ? "take only their" : "takes only its"} values until the file reads again.`,
        );
    }
    const keys = new Set<string>();
    for (const u of uses) {
      const key = aliasKey(u.arg);
      if (keys.has(key)) continue;
      keys.add(key);
      const src = aliasSource(u.arg.aliases);
      const s = this.#sources.get(src) as SourceState;
      if (this.#tables.get(key)?.sourceKey === s.key) continue;
      if (!s.ok) {
        this.#tables.set(key, { sourceKey: s.key, state: { unavailable: s.why, source: src } });
        continue;
      }
      const c = compileAliases(s.data, u.arg, s.commit);
      this.#tables.set(key, { sourceKey: s.key, state: c.table });
      if (c.warnings.length > 0) {
        const line = `${u.tool}'s \`${u.name}\` aliases from ${src} (at ${short(s.commit)}): ${c.warnings.join("; ")}.`;
        this.#o.log?.(`aliases: ${line}`);
        this.#tell(`alias-warning:${key}`, c.warnings.join("\n"), line);
      } else this.#notices.clear(`alias-warning:${key}`);
      if (c.notes.length > 0)
        this.#o.log?.(
          `aliases: ${u.tool}'s \`${u.name}\` aliases from ${src} (at ${short(s.commit)}), a note: ${c.notes.join("; ")}.`,
        );
    }
    for (const k of [...this.#tables.keys()]) if (!keys.has(k)) this.#tables.delete(k);
    for (const k of [...this.#sources.keys()]) if (!sources.has(k)) this.#sources.delete(k);
  }

  async #read(from: EnumAliases["from"], force: boolean): Promise<SourceState> {
    const repo = this.#o.repos().find((r) => r.id === from.repo);
    if (!repo) return { key: "unregistered", ok: false, why: `repo ${from.repo} isn't registered` };
    let commit: string | undefined;
    try {
      commit = await this.#commit(repo, force);
    } catch (err) {
      const why = `${repo.id} couldn't be read (${(err as Error).message.slice(0, 120)})`;
      return { key: why, ok: false, why };
    }
    if (commit === undefined) {
      const why = `${repo.id} has no fetched ${repo.defaultBranch} yet`;
      return { key: why, ok: false, why };
    }
    const key = `${commit}|${repo.gitDir}`;
    const had = this.#sources.get(`${from.repo}:${from.path}`);
    if (had?.key === key) return had;
    const fail = (why: string): SourceState => ({ key, ok: false, why, commit });
    let r: Awaited<ReturnType<typeof readTracked>>;
    try {
      r = await readTracked(this.#o.git, repo.gitDir, commit, [from.path]);
    } catch (err) {
      return fail(`${from.path} couldn't be read (${(err as Error).message.slice(0, 120)})`);
    }
    if (!r.ok) return fail(r.reason);
    const b = r.files.get(from.path) as Buffer;
    if (b.length > MAX_FILE_BYTES) return fail(`${from.path} is larger than ${MAX_FILE_BYTES / 1024} KiB`);
    let data: unknown;
    try {
      const text = b.toString("utf8");
      data = /\.json$/i.test(from.path) ? JSON.parse(text) : parse(text, { maxAliasCount: 50 });
    } catch (err) {
      return fail(
        `${from.path} at ${short(commit)} isn't valid ${/\.json$/i.test(from.path) ? "JSON" : "YAML"} (${(err as Error).message.split("\n")[0]?.slice(0, 120)})`,
      );
    }
    return { key, ok: true, commit, data };
  }

  async #commit(repo: ResolvedRepo, force: boolean): Promise<string | undefined> {
    const ttl = this.#o.commitTtlMs ?? 5_000;
    const c = this.#commits.get(repo.id);
    if (!force && c && c.gitDir === repo.gitDir && Date.now() - c.at < ttl) return c.commit;
    const commit = await readCommit(this.#o.git, repo);
    this.#commits.set(repo.id, { commit, at: Date.now(), gitDir: repo.gitDir });
    return commit;
  }

  /** Tells `line` when the slot's content (`value`, without the commit) differs from what it told last. */
  #tell(slot: string, value: string, line: string): void {
    if (!this.#notices.claim(slot, value)) return;
    try {
      this.#o.notify?.(line);
    } catch (err) {
      this.#o.log?.(`aliases: notice not sent: ${(err as Error).message}`);
    }
  }
}
