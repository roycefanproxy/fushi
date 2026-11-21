// fushid's side of upgrades (upgrade walkthrough §2.3, §2.7): the releases of FUSHI's GitHub repo
// (`upgrade.github`, read live), and Prepare run as fushid's own child: `tools/deploy-live.sh prepare --json
// <tag>` from the slot fushid itself runs from, its output logged to `~/.fushi/logs/upgrade/<id>.log`. The
// download is that script's (tools/github-release.ts), so chat and terminal share them.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Paths } from "../core/config/load.ts";
import { spawnProcess } from "../core/process/spawn.ts";
import type { Db } from "../core/registry/index.ts";
import { GitHub } from "../core/upgrade/github.ts";
import { Releases, type ReleasesOptions } from "../core/upgrade/releases.ts";
import type { PrepareResult } from "../core/upgrade/upgrades.ts";

/** Prepare can take a while: a download, an install (one online try), the check. */
const PREPARE_TIMEOUT_MS = 15 * 60_000;

/**
 * The GitHub token secret (`fushi secret set FUSHI_GITHUB_TOKEN`, read-only): a private repo, such as the
 * upstream, needs it; on a public one it only raises the rate limit.
 */
export const GITHUB_TOKEN_SECRET = "FUSHI_GITHUB_TOKEN";

/** Where GitHub is: the real one, or (tests) a fake one's origins. */
export interface GitHubPlace {
  api?: string;
  codeload?: string;
}

/** The releases of the repo `upgrade.github` names, or why there are none. */
export function releasesFor(o: {
  db: Db;
  home: string;
  repo: () => string;
  token?: () => string | undefined;
  place?: GitHubPlace;
  audit?: ReleasesOptions["audit"];
  now?: () => Date;
}): () => Releases | string {
  let releases: Releases | undefined;
  let gh: GitHub | undefined;
  let ghToken: string | undefined;
  const github = () => {
    const repo = o.repo();
    const token = o.token?.();
    if (!gh || gh.repo !== repo || ghToken !== token) {
      gh = new GitHub({ repo, ...(token ? { token } : {}), ...o.place });
      ghToken = token;
    }
    return gh;
  };
  return () => {
    try {
      github();
    } catch (err) {
      return `upgrade.github isn't usable: ${(err as Error).message}`;
    }
    releases ??= new Releases({
      db: o.db,
      home: o.home,
      github,
      ...(o.audit ? { audit: o.audit } : {}),
      ...(o.now ? { now: o.now } : {}),
    });
    return releases;
  };
}

/** `deploy-live.sh prepare --json <tag>` as fushid's child: the last stdout line is its JSON. */
export function prepareRunner(o: {
  root: string;
  paths: Pick<Paths, "home" | "persona">;
  repo: () => string;
  token?: () => string | undefined;
  place?: GitHubPlace;
  minFreeGiB: () => number;
}): (tag: string, log: string) => Promise<PrepareResult> {
  return async (tag, log) => {
    mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
    const write = (text: string) => {
      try {
        appendFileSync(log, text, { mode: 0o600 });
      } catch {}
    };
    write(`${new Date().toISOString()} prepare ${tag}\n`);
    // The optional token goes to the child by name; an empty secret list, since the list strips by value.
    const token = o.token?.();
    const r = await spawnProcess([join(o.root, "tools", "deploy-live.sh"), "prepare", "--json", tag], {
      env: { kind: "allowlist" },
      set: {
        FUSHI_HOME: o.paths.home,
        FUSHI_PERSONA: o.paths.persona,
        FUSHI_GITHUB_REPO: o.repo(),
        ...(token ? { FUSHI_GITHUB_TOKEN: token } : {}),
        ...(o.place?.api ? { FUSHI_GITHUB_API: o.place.api } : {}),
        ...(o.place?.codeload ? { FUSHI_GITHUB_CODELOAD: o.place.codeload } : {}),
        FUSHI_MIN_FREE_GIB: String(o.minFreeGiB()),
      },
      secrets: new Map(),
      cwd: o.root,
      timeoutMs: PREPARE_TIMEOUT_MS,
      capture: { bytes: 1_000_000 },
      onStderr: write,
    });
    const last = r.stdout.text.trim().split("\n").at(-1) ?? "";
    write(`exit ${r.exitCode ?? "none"}\n${r.stdout.text}\n`);
    try {
      const j = JSON.parse(last) as PrepareResult;
      if (typeof j === "object" && j !== null && "ok" in j) return j;
    } catch {}
    const why = r.stderr.text.trim().split("\n").at(-1) ?? "";
    return {
      ok: false,
      step: "prepare",
      reason: `prepare ${r.exitCode === null ? "timed out" : `exited ${r.exitCode}`}${why ? `: ${why.slice(0, 300)}` : ""}.`,
    };
  };
}
