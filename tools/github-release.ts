// A FUSHI release from GitHub (upgrade walkthrough §2.3, §2.7): the one implementation of the scan's refresh,
// the tag's checks, and the download, run by tools/deploy-live.sh for both the chat
// upgrade's prepare (fushid's child) and a terminal deploy. One JSON line on stdout; human lines on stderr.
//
//   tools/github-release.ts refresh
//       Scans GitHub now (src/core/upgrade/releases.ts refreshScan): the tags, their tag objects, whether
//       each is on main; sights each annotated tag into the registry's release_tags ledger.
//       {"ok":true,"tags":N,"moved":[…]} or {"ok":false,"step":"fetch","reason"}.
//   tools/github-release.ts resolve <tag>
//       The tag's checks against the last scan (scanned once now if it lacks the tag): annotated, on main,
//       not moved since the ledger first saw it, its GitHub Release published and not marked pre-release.
//       {"ok":true,"tag","commit","message","date","schema","floor"} or {"ok":false,"step":"tag","reason"}.
//   tools/github-release.ts get <tag> <dir> [--only <tag>] [--allow-prerelease <tag>]
//       The checks, then the release's files in <dir> (the slot's .partial): from the kept download when
//       it holds the commit and its sha256 still matches, else downloaded from GitHub; the archive's entries
//       checked before extraction (src/core/upgrade/download.ts). No git runs.
//       {"ok":true,"commit","sha256","bytes","from"} or {"ok":false,"step":"tag"|"download","reason"}.
//       For tools/release.sh's install check, each flag naming the same tag: --only scans GitHub now for that
//       tag alone (refreshScan's `only`: the tag list asked for its name, its one tag object and on-main
//       compare, the release list; about 5 API requests and the download, whatever the number of tags);
//       --allow-prerelease lets its Release be marked pre-release (the one exception, before the check
//       publishes it; no Release, or a draft, still refuses).
//
// The repo: FUSHI_GITHUB_REPO, else config.yaml's upgrade.github, else the upstream
// (src/core/upgrade/upstream.ts). A token: FUSHI_GITHUB_TOKEN (read-only; a private repo needs it). Tests
// only: FUSHI_GITHUB_API and FUSHI_GITHUB_CODELOAD (a fake GitHub), FUSHI_DEPLOY_BRANCH.
import { existsSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { readScan, type ScanTag } from "../src/core/upgrade/cache.ts";
import { DownloadError, getRelease } from "../src/core/upgrade/download.ts";
import { GITHUB_REPO, GitHub } from "../src/core/upgrade/github.ts";
import {
  hasLedger,
  ledgerRow,
  parseSemver,
  parseTagMessage,
  refreshScan,
  releaseRefusal,
  sightTag,
} from "../src/core/upgrade/releases.ts";
import { UPSTREAM } from "../src/core/upgrade/upstream.ts";

const home = process.env.FUSHI_HOME || join(process.env.HOME ?? "", ".fushi");
const persona = process.env.FUSHI_PERSONA || "fushi";
const branch = process.env.FUSHI_DEPLOY_BRANCH || "main";

class Refusal extends Error {
  readonly step: string;
  constructor(step: string, reason: string) {
    super(reason);
    this.step = step;
  }
}

function say(line: string): void {
  process.stderr.write(`deploy: ${line}\n`);
}

/** config.yaml's `upgrade` block, or nothing. */
function upgradeConfig(): Record<string, unknown> {
  try {
    const c = parse(readFileSync(join(home, "personas", persona, "config.yaml"), "utf8")) as {
      upgrade?: Record<string, unknown>;
    };
    return c?.upgrade && typeof c.upgrade === "object" ? c.upgrade : {};
  } catch {
    return {};
  }
}

function github(note: boolean): GitHub {
  const cfg = upgradeConfig();
  if (note && cfg.repo !== undefined)
    say(`note: upgrade.repo in config.yaml isn't used any more: releases come from GitHub (upgrade.github)`);
  const repo = process.env.FUSHI_GITHUB_REPO || (typeof cfg.github === "string" ? cfg.github : UPSTREAM);
  if (!GITHUB_REPO.test(repo))
    throw new Refusal("setup", `upgrade.github in config.yaml isn't a GitHub repo (owner/name): ${repo}`);
  return new GitHub({
    repo,
    ...(process.env.FUSHI_GITHUB_TOKEN ? { token: process.env.FUSHI_GITHUB_TOKEN } : {}),
    ...(process.env.FUSHI_GITHUB_API ? { api: process.env.FUSHI_GITHUB_API } : {}),
    ...(process.env.FUSHI_GITHUB_CODELOAD ? { codeload: process.env.FUSHI_GITHUB_CODELOAD } : {}),
  });
}

/** fushid's registry, for the ledger only (never migrated here); undefined before the first start. */
function registry(): DatabaseSync | undefined {
  const file = join(home, "registry", `${persona}.sqlite`);
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 10000");
  if (hasLedger(db)) return db;
  db.close();
  return undefined;
}

async function refresh(gh: GitHub, db: DatabaseSync | undefined, only?: string) {
  try {
    return await refreshScan({
      github: gh,
      home,
      branch,
      ...(db ? { db } : {}),
      ...(only ? { only } : {}),
      now: new Date(),
    });
  } catch (err) {
    throw new Refusal("fetch", `couldn't read FUSHI's releases from GitHub: ${(err as Error).message}`);
  }
}

/** §2.3 rules 1–4 and 6 for `tag`, from the last scan; `allowPrerelease`: its Release may be a pre-release. */
async function resolve(
  gh: GitHub,
  db: DatabaseSync | undefined,
  tag: string,
  allowPrerelease = false,
): Promise<ScanTag> {
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag) || !parseSemver(tag))
    throw new Refusal(
      "tag",
      `${tag} isn't a release tag. Only release tags can be installed (vMAJOR.MINOR.PATCH). An urgent fix is a patch release: tools/release.sh.`,
    );
  let t = readScan(home, gh.repo)?.tags.find((x) => x.tag === tag);
  if (!t) {
    let why = "";
    try {
      await refresh(gh, db);
    } catch (err) {
      why = (err as Error).message;
    }
    t = readScan(home, gh.repo)?.tags.find((x) => x.tag === tag);
    if (!t)
      throw new Refusal(
        "tag",
        why ? `${why}, and the last scan has no ${tag}` : `${tag} isn't a release on GitHub (${gh.repo})`,
      );
  }
  if (t.type !== "tag")
    throw new Refusal("tag", `${tag} isn't an annotated release tag (tools/release.sh makes those)`);
  if (t.onMain !== true)
    throw new Refusal(
      "tag",
      `${tag} (${t.commit.slice(0, 7)}) isn't on ${branch}. Only commits on ${branch} are installed.`,
    );
  if (db) {
    const row = ledgerRow(db, tag) ?? sightTag(db, tag, t.commit, new Date());
    if (row.movedTo !== undefined || row.commit !== t.commit)
      throw new Refusal(
        "tag",
        `${tag} moved (was ${row.commit.slice(0, 7)}, now ${(row.movedTo ?? t.commit).slice(0, 7)}). I won't install a moved tag: release a new version.`,
      );
  }
  const unpublished = releaseRefusal(
    tag,
    allowPrerelease && t.release === "prerelease" ? "published" : t.release,
  );
  if (unpublished) throw new Refusal("tag", unpublished.text);
  return t;
}

/** `get <tag> <dir>`'s flags, each naming that same tag; undefined for anything else (a usage error). */
function getFlags(rest: string[]): { only: boolean; allow: boolean } | undefined {
  if (rest.length < 2 || rest.length % 2 !== 0) return undefined;
  const out = { only: false, allow: false };
  for (let i = 2; i < rest.length; i += 2) {
    const key = rest[i] === "--only" ? "only" : rest[i] === "--allow-prerelease" ? "allow" : undefined;
    if (!key || out[key] || rest[i + 1] !== rest[0]) return undefined;
    out[key] = true;
  }
  return out;
}

function usage(): never {
  // Written synchronously: process.exit right after would cut an async pipe write short.
  writeSync(
    2,
    "usage: tools/github-release.ts refresh | resolve <tag> | get <tag> <dir> [--only <tag>] [--allow-prerelease <tag>]\n",
  );
  process.exit(2);
}

async function main(argv: string[]): Promise<Record<string, unknown>> {
  const [cmd, ...rest] = argv;
  const gh = github(cmd !== "resolve");
  const db = registry();
  try {
    if (cmd === "refresh" && rest.length === 0) {
      const r = await refresh(gh, db);
      for (const m of r.moved)
        say(
          `${m.tag} moved on GitHub (was ${m.was.slice(0, 7)}, now ${m.now.slice(0, 7)}): refused for good`,
        );
      return { ok: true, tags: r.scan.tags.length, moved: r.moved };
    }
    if (cmd === "resolve" && rest.length === 1) {
      const t = await resolve(gh, db, rest[0] as string);
      const m = parseTagMessage(t.message);
      return {
        ok: true,
        tag: t.tag,
        commit: t.commit,
        message: t.message.trim(),
        date: t.date,
        schema: m.schema ?? null,
        floor: m.floor ?? null,
      };
    }
    const flags = cmd === "get" ? getFlags(rest) : undefined;
    if (flags) {
      if (flags.only) await refresh(gh, db, rest[0]);
      const t = await resolve(gh, db, rest[0] as string, flags.allow);
      try {
        const r = await getRelease({
          home,
          github: gh,
          repo: gh.repo,
          tag: t.tag,
          commit: t.commit,
          message: t.message,
          date: t.date,
          dir: rest[1] as string,
        });
        say(
          r.from === "cache"
            ? `${t.tag}: the download kept since ${r.download.downloadedAt} (sha256 ${r.download.sha256.slice(0, 12)} matches)`
            : `${t.tag}: downloaded from GitHub (${r.download.bytes} bytes, sha256 ${r.download.sha256.slice(0, 12)})`,
        );
        return {
          ok: true,
          commit: t.commit,
          sha256: r.download.sha256,
          bytes: r.download.bytes,
          from: r.from,
        };
      } catch (err) {
        if (err instanceof DownloadError) throw new Refusal(err.step, err.message);
        throw err;
      }
    }
    return usage();
  } finally {
    db?.close();
  }
}

try {
  const out = await main(process.argv.slice(2));
  console.log(JSON.stringify(out));
} catch (err) {
  const step = err instanceof Refusal ? err.step : "setup";
  console.log(JSON.stringify({ ok: false, step, reason: (err as Error).message }));
  process.exit(1);
}
