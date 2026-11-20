// Releases from GitHub (upgrade walkthrough §2.1–§2.3, §2.7, journeys j and l): the REST client's limits (only
// api.github.com and codeload.github.com, timeouts, a size cap), the scan and its checks (annotated, on main,
// unmoved since first seen, the schema floor both ways), and the download verified against the commit's tree.
// A fake GitHub on node:http serves a real local repo; nothing reaches the network.
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { listDownloads, readDownload, readScan } from "../src/core/upgrade/cache.ts";
import { getRelease, sha256File } from "../src/core/upgrade/download.ts";
import { GitHub, type GitHubError } from "../src/core/upgrade/github.ts";
import {
  assess,
  compareSemver,
  ledgerRow,
  parseSemver,
  parseTagMessage,
  Releases,
  type ReleaseTag,
  refreshScan,
  sightTag,
  skippedLines,
} from "../src/core/upgrade/releases.ts";
import { FakeGitHub, makeTar, type TarEntry } from "./support/fake-github.ts";
import { git, TempRepo } from "./support/gitrepo.ts";

const LIVE_SCHEMA = 19;
const MSG = (schema: number, floor: number) =>
  `tests: mac 3 · ci run 7 (PR #5) · node 26.11.0 · schema ${schema} · floor ${floor}`;

async function origin() {
  const repo = await TempRepo.create("fgh-origin-");
  const tag = (name: string, message?: string, commit = "HEAD") =>
    git(["tag", ...(message ? ["-a", "-m", name, "-m", message] : []), name, commit], repo.dir);
  return { repo, tag };
}

function world(gh: FakeGitHub, o: { maxBytes?: number; timeoutMs?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "fgh-home-"));
  const db = openRegistry(join(home, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db);
  const client = new GitHub({ repo: gh.repo, api: gh.api, codeload: gh.codeload, ...o });
  const releases = new Releases({ db, home, github: () => client, audit });
  return { home, db, audit, client, releases };
}

describe("upgrade: the GitHub client", () => {
  let o: Awaited<ReturnType<typeof origin>>;
  let gh: FakeGitHub;
  let head: string;
  before(async () => {
    o = await origin();
    head = await o.repo.commit({ "README.md": "x\n" }, "one");
    gh = await FakeGitHub.start(o.repo.dir);
  });
  after(() => gh.close());

  it("refuses a redirect to any host but api.github.com and codeload.github.com", async () => {
    const w = world(gh);
    const other = await FakeGitHub.start(o.repo.dir, gh.repo);
    try {
      gh.redirectTo = `${other.codeload}/${gh.repo}/legacy.tar.gz/${head}`;
      const file = join(w.home, "t.tar.gz");
      await assert.rejects(w.client.tarball(head, file), (e: GitHubError) => {
        assert.equal(e.kind, "refused");
        assert.match(
          e.message,
          /^GitHub redirected to 127\.0\.0\.1:\d+, which isn't 127\.0\.0\.1:\d+ or 127\.0\.0\.1:\d+: refused$/,
        );
        return true;
      });
      assert.equal(other.downloads.length, 0, "the other host was never asked");
      assert.ok(!existsSync(file));
    } finally {
      gh.redirectTo = undefined;
      await other.close();
    }
    // The real hosts are the defaults.
    assert.throws(() => new GitHub({ repo: "not a repo" }), /isn't a GitHub repo/);
  });

  it("caps the download's size: by its Content-Length, and while it streams", async () => {
    const w = world(gh, { maxBytes: 1024 * 1024 });
    const file = join(w.home, "t.tar.gz");
    try {
      gh.huge = { bytes: 3 * 1024 * 1024 };
      await assert.rejects(w.client.tarball(head, file), /the release download is 3 MB, over the 1 MB cap/);
      gh.huge = { bytes: 3 * 1024 * 1024, noLength: true };
      await assert.rejects(
        w.client.tarball(head, file),
        (e: GitHubError) => e.kind === "too_big" && /passed the 1 MB cap/.test(e.message),
      );
      assert.ok(!existsSync(file), "no partial file left");
    } finally {
      gh.huge = undefined;
    }
    assert.ok((await w.client.tarball(head, file)) > 0);
  });

  it("a token goes to the API only; GitHub down or slow is 'unreachable'; the rate limit is named", async () => {
    const w = world(gh);
    const withToken = new GitHub({ repo: gh.repo, api: gh.api, codeload: gh.codeload, token: "t0k" });
    assert.ok(
      (await withToken.tarball(head, join(w.home, "a.tar.gz"))) > 0,
      "codeload refuses a token: none was sent",
    );
    gh.down = true;
    try {
      await assert.rejects(
        w.client.tags(),
        (e: GitHubError) => e.kind === "unreachable" && /^couldn't reach GitHub \(/.test(e.message),
      );
    } finally {
      gh.down = false;
    }
    const slow = new GitHub({
      repo: gh.repo,
      api: gh.api,
      timeoutMs: 50,
      fetch: (_u, init) =>
        new Promise((_r, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    });
    await assert.rejects(slow.tags(), /GitHub didn't answer within 0 s/);
    const limited = new GitHub({
      repo: gh.repo,
      fetch: async () =>
        new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
        }),
    });
    await assert.rejects(
      limited.tags(),
      (e: GitHubError) =>
        e.kind === "rate_limited" &&
        /60 requests an hour without a token\) until \d\d:\d\d UTC/.test(e.message),
    );
  });
});

describe("upgrade: the scan of GitHub and which tags can be installed", () => {
  it("picks the newest annotated release on main above live; refuses lightweight, off-main, pre-floor and floor tags", async () => {
    const o = await origin();
    await o.repo.commit({ "README.md": "0\n" }, "zero");
    await o.tag("v0.1.0", "v0.1.0");
    const live = await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.2.0", MSG(19, 18));
    await o.repo.commit({ "README.md": "2\n" }, "two");
    await o.tag("v0.3.0", MSG(20, 19));
    await o.repo.commit({ "README.md": "3\n" }, "three");
    await o.tag("v0.3.2");
    await git(["checkout", "-q", "-b", "side"], o.repo.dir);
    await o.repo.commit({ "README.md": "side\n" }, "side");
    await o.tag("v0.3.1", MSG(20, 19));
    await git(["checkout", "-q", "main"], o.repo.dir);
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      const r = await w.releases.fetch();
      assert.deepEqual(r, { ok: true, moved: [] });
      const liveFacts = { commit: live, tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      const picked = await w.releases.pick(liveFacts);
      assert.equal(picked.kind === "ok" ? picked.a.tag.tag : picked.kind, "v0.3.0");
      assert.equal(picked.kind === "ok" ? picked.a.direction : "", "up");
      // v0.3.1 is newer than v0.3.0 but off main: named, not passed over; the lightweight v0.3.2 isn't.
      assert.deepEqual(
        picked.skipped.map((s) => [s.tag.tag, s.code]),
        [["v0.3.1", "not_main"]],
      );
      assert.deepEqual(
        skippedLines(picked.skipped).map((l) => l.replace(/[0-9a-f]{7}/, "<sha>")),
        ["Newer, not offered: v0.3.1 (<sha>) isn't on main."],
      );
      // From v0.3.0, nothing above is installable: v0.3.1 off main is what there is to tell.
      const from030live = {
        commit: picked.kind === "ok" ? picked.a.tag.commit : "",
        tag: "v0.3.0",
        schema: 20,
        floor: 19,
      };
      const none = await w.releases.pick(from030live);
      assert.deepEqual(
        [none.kind, none.skipped.map((s) => [s.tag.tag, s.code])],
        ["none", [["v0.3.1", "not_main"]]],
      );
      const why = async (t: string) => {
        const a = await w.releases.pin(liveFacts, t);
        return a && !a.ok ? a.code : a?.ok ? "ok" : "missing";
      };
      assert.equal(await why("v0.3.2"), "lightweight");
      assert.equal(await why("v0.3.1"), "not_main");
      assert.equal(await why("v0.1.0"), "pre_floor");
      assert.equal(await why("v0.2.0"), "live");
      assert.equal(await why("v9.9.9"), "missing");
      const off = await w.releases.pin(liveFacts, "v0.3.1");
      assert.match(
        off && !off.ok ? off.text : "",
        /^v0\.3\.1 \([0-9a-f]{7}\) isn't on main\. Only commits on main are installed\.$/,
      );
      const light = await w.releases.pin(liveFacts, "v0.3.2");
      assert.equal(
        light && !light.ok ? light.text : "",
        "v0.3.2 isn't an annotated release tag (tools/release.sh makes those).",
      );
      // A registry whose floor passed v0.2.0's schema: going back below it is a terminal restore.
      const later = { ...liveFacts, commit: "f".repeat(40), tag: "v0.5.0", schema: 22, floor: 21 };
      const back = await w.releases.pin(later, "v0.2.0");
      assert.equal(back?.ok ? "ok" : back?.code, "below_floor");
      // A target whose floor is above what live knows: it names the release needed first.
      const old = { ...liveFacts, commit: "e".repeat(40), tag: "v0.1.5", schema: 18 };
      const ahead = await w.releases.pin(old, "v0.3.0");
      assert.match(
        ahead && !ahead.ok ? ahead.text : "",
        /needs v0\.2\.0 first \(its schema floor is 19; v0\.1\.5 knows 18\)/,
      );
      const from030 = { ...liveFacts, commit: "d".repeat(40), tag: "v0.3.0", schema: 20, floor: 19 };
      const down = await w.releases.pin(from030, "v0.2.0");
      assert.equal(down?.ok && down.direction, "back");
      // The card's changes, from GitHub's compare.
      const tagged = picked.kind === "ok" ? picked.a.tag.commit : "";
      assert.deepEqual(await w.releases.subjects(live, tagged), { lines: ["two"], more: 0 });
    } finally {
      await gh.close();
    }
  });

  it("a scan takes a handful of requests: the tag and release lists, then only what is new", async () => {
    const o = await origin();
    await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.2.0", MSG(19, 18));
    await o.repo.commit({ "README.md": "2\n" }, "two");
    await o.tag("v0.2.1", MSG(19, 18));
    await o.tag("v0.2.2");
    await o.tag("not-semver", "x");
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      assert.equal((await w.releases.fetch()).ok, true);
      // The two lists; two tag objects; two on-main checks (the lightweight tag needs neither).
      assert.deepEqual(
        [gh.count("git/matching-refs"), gh.count("releases"), gh.count("git/tags/"), gh.count("compare/")],
        [1, 1, 2, 2],
      );
      gh.requests.length = 0;
      assert.equal((await w.releases.fetch()).ok, true);
      assert.deepEqual(
        gh.requests,
        [`GET /repos/${gh.repo}/git/matching-refs/tags/v`, `GET /repos/${gh.repo}/releases`],
        "nothing new: the two lists, a request each (Releases can change, so the release list is read every scan)",
      );
      // A new release: its tag object and its on-main check.
      await o.repo.commit({ "README.md": "3\n" }, "three");
      await o.tag("v0.3.0", MSG(20, 19));
      gh.requests.length = 0;
      await w.releases.fetch();
      assert.equal(gh.requests.length, 4);
      // `/fushi status` reads the scan: no request at all.
      gh.requests.length = 0;
      await w.releases.pick({ commit: "a".repeat(40), tag: "v0.2.0", schema: 19, floor: 18 });
      assert.deepEqual(gh.requests, []);
      assert.ok(w.releases.scannedAt());
    } finally {
      await gh.close();
    }
  });

  it("a moved tag is refused for good: the ledger keeps the first commit (journey j 1, 2)", async () => {
    const o = await origin();
    const first = await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.3.0", MSG(20, 19));
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      await w.releases.fetch();
      const live = { commit: "a".repeat(40), tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      assert.equal((await w.releases.pin(live, "v0.3.0"))?.ok, true);
      const second = await o.repo.commit({ "README.md": "2\n" }, "two");
      await git(["tag", "-f", "-a", "-m", "v0.3.0", "-m", MSG(20, 19), "v0.3.0", second], o.repo.dir);
      const r = await w.releases.fetch();
      assert.deepEqual(r.moved, [{ tag: "v0.3.0", was: first, now: second }]);
      const a = await w.releases.pin(live, "v0.3.0");
      assert.equal(a?.ok ? "ok" : a?.code, "moved");
      assert.match(
        a && !a.ok ? a.text : "",
        /moved on GitHub \(was \w{7}, now \w{7}\).*release a new version \(v0\.3\.1\)/,
      );
      assert.equal(
        (
          w.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'release.tag_moved'").get() as {
            n: number;
          }
        ).n,
        1,
      );
      // Moved back: still refused, the ledger remembers.
      await git(["tag", "-f", "-a", "-m", "v0.3.0", "-m", MSG(20, 19), "v0.3.0", first], o.repo.dir);
      await w.releases.fetch();
      assert.equal((await w.releases.pin(live, "v0.3.0"))?.ok, false);
      assert.equal(ledgerRow(w.db, "v0.3.0")?.commit, first);
      // A fresh home (the scan gone) with the same registry: the ledger still refuses it.
      assert.equal(sightTag(w.db, "v0.3.0", second, new Date()).movedTo, second);
    } finally {
      await gh.close();
    }
  });

  it("a tag deleted on GitHub stays in the scan (journey j 7); a scan of another repo is never used", async () => {
    const o = await origin();
    await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.3.0", MSG(20, 19));
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      await w.releases.fetch();
      await git(["tag", "-d", "v0.3.0"], o.repo.dir);
      await w.releases.fetch();
      const live = { commit: "a".repeat(40), tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      assert.equal((await w.releases.pin(live, "v0.3.0"))?.ok, true);
      assert.equal(readScan(w.home, gh.repo)?.tags[0]?.gone, true);
      assert.equal(readScan(w.home, "someone/else"), undefined);
    } finally {
      await gh.close();
    }
  });

  it("a release is installable only with a published GitHub Release that isn't marked pre-release", async () => {
    const o = await origin();
    const live = await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.2.0", MSG(19, 18));
    await o.repo.commit({ "README.md": "2\n" }, "two");
    await o.tag("v0.2.1", MSG(19, 18));
    await o.repo.commit({ "README.md": "3\n" }, "three");
    await o.tag("v0.3.0", MSG(19, 18));
    await o.repo.commit({ "README.md": "4\n" }, "four");
    await o.tag("v0.3.1", MSG(19, 18));
    await o.repo.commit({ "README.md": "5\n" }, "five");
    await o.tag("v0.3.2", MSG(19, 18));
    const gh = await FakeGitHub.start(o.repo.dir);
    // v0.3.2 a draft (GitHub lists it only to a token that can push), v0.3.1 no Release at all, v0.3.0
    // withdrawn (marked pre-release), v0.2.1 withdrawn too; v0.2.0 (live) published.
    gh.releases.set("v0.3.2", { draft: true });
    gh.releases.set("v0.3.1", null);
    gh.releases.set("v0.3.0", { prerelease: true });
    gh.releases.set("v0.2.1", { prerelease: true });
    try {
      const w = world(gh);
      assert.equal((await w.releases.fetch()).ok, true);
      assert.deepEqual(
        readScan(w.home, gh.repo)?.tags.map((t) => [t.tag, t.release ?? "none"]),
        [
          ["v0.2.0", "published"],
          ["v0.2.1", "prerelease"],
          ["v0.3.0", "prerelease"],
          ["v0.3.1", "none"],
          ["v0.3.2", "none"],
        ],
      );
      const facts = { commit: live, tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      const pinned = async (t: string, f = facts) => {
        const a = await w.releases.pin(f, t);
        return a?.ok ? "ok" : `${a?.code}: ${a?.text}`;
      };
      assert.equal(
        await pinned("v0.3.0"),
        "withdrawn: v0.3.0 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked.",
      );
      assert.equal(
        await pinned("v0.3.1"),
        "unreleased: v0.3.1 has no published GitHub Release. Only published releases are installed.",
      );
      assert.equal(await pinned("v0.3.2"), (await pinned("v0.3.1")).replaceAll("v0.3.1", "v0.3.2"));
      // `/fushi upgrade`: nothing above live is installable; the newest is the refusal, the rest named.
      const picked = await w.releases.pick(facts);
      assert.equal(picked.kind, "refused");
      assert.equal(picked.kind === "refused" ? picked.a.tag.tag : "", "v0.3.2");
      assert.deepEqual(skippedLines(picked.skipped), []);
      // Publish v0.2.1's Release (clear the flag): offered, with the newer three named on the card.
      gh.releases.set("v0.2.1", {});
      await w.releases.fetch();
      const now = await w.releases.pick(facts);
      assert.equal(now.kind === "ok" ? now.a.tag.tag : now.kind, "v0.2.1");
      assert.deepEqual(skippedLines(now.skipped), [
        "Newer, not offered: v0.3.2 has no published GitHub Release.",
        "Newer, not offered: v0.3.1 has no published GitHub Release.",
        "Newer, not offered: v0.3.0 was withdrawn on GitHub (marked pre-release).",
      ]);
      // Going back too: from v0.3.0 (say it went live before it was withdrawn), v0.2.0 is fine; withdrawing
      // the live version changes nothing for it.
      const on030 = { ...facts, commit: (readScan(w.home, gh.repo)?.tags[2]?.commit ?? "") as string };
      const from030 = { ...on030, tag: "v0.3.0" };
      assert.equal(await pinned("v0.2.0", from030), "ok");
      assert.equal(await pinned("v0.3.0", from030), "live: v0.3.0 is already live.");
      gh.releases.set("v0.2.0", { prerelease: true });
      await w.releases.fetch();
      assert.match(await pinned("v0.2.0", from030), /^withdrawn: v0\.2\.0 was withdrawn on GitHub/);
      // GitHub unreachable: the last scan's Release states hold.
      gh.down = true;
      try {
        assert.equal((await w.releases.fetch()).ok, false);
        assert.match(await pinned("v0.2.0", from030), /^withdrawn: /);
        assert.equal(await pinned("v0.2.1"), "ok");
      } finally {
        gh.down = false;
      }
      // A token that can push sees the draft: still not published, still refused.
      const authed = new GitHub({ repo: gh.repo, api: gh.api, codeload: gh.codeload, token: "t0k" });
      assert.ok((await authed.releases()).some((r) => r.tag === "v0.3.2" && r.draft));
      const seen = new Releases({ db: w.db, home: w.home, github: () => authed });
      assert.equal((await seen.fetch()).ok, true);
      const draft = await seen.pin(facts, "v0.3.2");
      assert.equal(draft?.ok ? "ok" : draft?.code, "unreleased");
    } finally {
      await gh.close();
    }
  });

  it("a scan of one tag (the install check) is four requests whatever the number of tags, and leaves the others as they were", async () => {
    const o = await origin();
    for (let i = 0; i < 6; i++) {
      await o.repo.commit({ "README.md": `${i}\n` }, `c${i}`);
      await o.tag(`v0.2.${i}`, MSG(19, 18));
    }
    await o.tag("v0.2.50", MSG(19, 18));
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      // A fresh home: the tag list asked for v0.2.5's name (v0.2.50 matches the prefix, and is left out),
      // the release list, v0.2.5's tag object and its compare.
      await refreshScan({ github: w.client, home: w.home, branch: "main", now: new Date(), only: "v0.2.5" });
      assert.deepEqual(
        gh.requests.map((r) => r.replace(/[0-9a-f]{40}/g, "<sha>")),
        [
          `GET /repos/${gh.repo}/git/matching-refs/tags/v0.2.5`,
          `GET /repos/${gh.repo}/releases`,
          `GET /repos/${gh.repo}/git/tags/<sha>`,
          `GET /repos/${gh.repo}/compare/<sha>...main`,
        ],
      );
      assert.deepEqual(
        readScan(w.home, gh.repo)?.tags.map((t) => [t.tag, t.onMain, t.release]),
        [["v0.2.5", true, "published"]],
      );
      // After a full scan, one of a single tag keeps the others, none marked gone; their Release states
      // come from the full release list.
      await w.releases.fetch();
      gh.releases.set("v0.2.1", { prerelease: true });
      await refreshScan({ github: w.client, home: w.home, branch: "main", now: new Date(), only: "v0.2.5" });
      const tags = readScan(w.home, gh.repo)?.tags ?? [];
      assert.equal(tags.length, 7);
      assert.ok(tags.every((t) => !t.gone));
      assert.equal(tags.find((t) => t.tag === "v0.2.1")?.release, "prerelease");
    } finally {
      await gh.close();
    }
  });

  it("plain /fushi upgrade: GitHub's latest Release, that one tag checked, in four requests whatever the number of tags", async () => {
    const o = await origin();
    const live = await o.repo.commit({ "README.md": "0\n" }, "zero");
    await o.tag("v0.2.0", MSG(19, 18));
    for (let i = 1; i <= 7; i++) {
      await o.repo.commit({ "README.md": `${i}\n` }, `c${i}`);
      await o.tag(`v0.2.${i}`, MSG(19, 18));
    }
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      const facts = { commit: live, tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      const q = await w.releases.latest(facts);
      assert.equal(q.kind === "ok" ? q.a.tag.tag : q.kind, "v0.2.7");
      assert.deepEqual(
        gh.requests.map((r) => r.replace(/[0-9a-f]{40}/g, "<sha>")),
        [
          `GET /repos/${gh.repo}/releases/latest`,
          `GET /repos/${gh.repo}/git/matching-refs/tags/v0.2.7`,
          `GET /repos/${gh.repo}/git/tags/<sha>`,
          `GET /repos/${gh.repo}/compare/<sha>...main`,
        ],
      );
      // Then prepare's download: one more API request and codeload's.
      const commit = q.kind === "ok" ? q.a.tag.commit : "";
      await getRelease({
        home: w.home,
        github: w.client,
        repo: gh.repo,
        tag: "v0.2.7",
        commit,
        message: "",
        date: "",
        dir: join(w.home, "slot"),
      });
      assert.equal(gh.requests.length, 5);
      assert.equal(gh.downloads.length, 1);
      // Withdrawn: GitHub's latest is the previous release, which goes through the same checks.
      gh.releases.set("v0.2.7", { prerelease: true });
      const prev = await w.releases.latest(facts);
      assert.equal(prev.kind === "ok" ? prev.a.tag.tag : prev.kind, "v0.2.6");
      // Live is the latest: nothing newer, the full scan answers.
      const on026 = { ...facts, tag: "v0.2.6", commit: prev.kind === "ok" ? prev.a.tag.commit : "" };
      assert.deepEqual(await w.releases.latest(on026), { kind: "fallback", why: "not_newer" });
      // GitHub can't be reached: said so, for the offline path.
      gh.down = true;
      try {
        const away = await w.releases.latest(facts);
        assert.equal(away.kind === "fallback" && away.why, "error");
        assert.equal(away.kind === "fallback" && away.unreachable, true);
      } finally {
        gh.down = false;
      }
      // No Release at all (404): the full scan, whose refusal names it.
      for (let i = 0; i <= 7; i++) gh.releases.set(`v0.2.${i}`, null);
      assert.deepEqual(await w.releases.latest(facts), { kind: "fallback", why: "none" });
      await w.releases.fetch();
      const none = await w.releases.pick(facts);
      assert.equal(
        none.kind === "refused" ? none.a.text : none.kind,
        "v0.2.7 has no published GitHub Release. Only published releases are installed.",
      );
    } finally {
      await gh.close();
    }
  });

  it("plain /fushi upgrade: a latest Release a check refuses falls back to the full scan, which says why", async () => {
    const o = await origin();
    const live = await o.repo.commit({ "README.md": "0\n" }, "zero");
    await o.tag("v0.2.0", MSG(19, 18));
    await o.repo.commit({ "README.md": "1\n" }, "one");
    // Its floor is above what live knows.
    await o.tag("v0.3.0", MSG(21, 20));
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      const facts = { commit: live, tag: "v0.2.0", schema: LIVE_SCHEMA, floor: 18 };
      assert.deepEqual(await w.releases.latest(facts), { kind: "fallback", why: "refused" });
      await w.releases.fetch();
      const picked = await w.releases.pick(facts);
      assert.equal(picked.kind === "refused" ? picked.a.code : picked.kind, "needs_first");
      assert.match(
        picked.kind === "refused" ? picked.a.text : "",
        /^v0\.3\.0 needs a release that knows schema 20 first/,
      );
    } finally {
      await gh.close();
    }
  });

  it("a scan fails, keeping the last one, when GitHub's release list can't be read", async () => {
    const o = await origin();
    await o.repo.commit({ "README.md": "1\n" }, "one");
    await o.tag("v0.3.0", MSG(20, 19));
    const gh = await FakeGitHub.start(o.repo.dir);
    try {
      const w = world(gh);
      await w.releases.fetch();
      const at = readScan(w.home, gh.repo)?.at;
      const client = new GitHub({
        repo: gh.repo,
        api: gh.api,
        codeload: gh.codeload,
        fetch: async (u, init) =>
          String(u).includes("/releases") ? new Response("{}", { status: 500 }) : fetch(u, init),
      });
      const r = await new Releases({ db: w.db, home: w.home, github: () => client }).fetch();
      assert.equal(r.ok, false);
      assert.match(r.reason ?? "", /GitHub answered 500 for \/repos\/owner\/fushi\/releases/);
      assert.equal(readScan(w.home, gh.repo)?.at, at, "the last scan stays");
    } finally {
      await gh.close();
    }
  });

  it("below the floor names the oldest release that works from here (journey h 2′)", () => {
    const t = (tag: string, schema: number, floor: number) => ({
      tag,
      semver: parseSemver(tag),
      commit: tag.replace(/\W/g, "").padEnd(40, "0"),
      annotated: true,
      date: "",
      message: "",
      schema,
      floor,
      release: "published" as const,
    });
    const all = [t("v0.2.0", 19, 18), t("v0.4.0", 21, 19), t("v0.5.0", 22, 21)];
    const live = { commit: "f".repeat(40), tag: "v0.6.0", schema: 23, floor: 22 };
    const a = assess(all[0] as ReleaseTag, live, {
      pinned: true,
      ledger: undefined,
      onMain: true,
      others: all,
    });
    assert.equal(a.ok ? "ok" : a.code, "below_floor");
    assert.match(a.ok ? "" : a.text, /`\/fushi upgrade v0\.5\.0` is the oldest that works from here\.$/);
  });

  it("semver order and the tag message", () => {
    const v = (t: string) => parseSemver(t) as NonNullable<ReturnType<typeof parseSemver>>;
    assert.ok(compareSemver(v("v0.10.0"), v("v0.9.9")) > 0);
    assert.ok(compareSemver(v("v1.0.0-rc.1"), v("v1.0.0")) < 0);
    assert.equal(parseSemver("v2-test"), undefined);
    assert.deepEqual(parseTagMessage(`v0.2.1\n\n${MSG(19, 18)}\n`), { tests: 3, schema: 19, floor: 18 });
    // Since CI runs the [mac] tests, the message has no count.
    assert.deepEqual(parseTagMessage("ci run 7 (PR #5) · node 26.11.0 · schema 20 · floor 19"), {
      schema: 20,
      floor: 19,
    });
    assert.deepEqual(parseTagMessage("v0.1.0"), {});
  });
});

describe("upgrade: the download, kept with its sha256", () => {
  let o: Awaited<ReturnType<typeof origin>>;
  let gh: FakeGitHub;
  let c1: string;
  before(async () => {
    o = await origin();
    c1 = await o.repo.commit(
      {
        "README.md": "fake\n",
        "CLAUDE.md": "guide\n",
        "AGENTS.md": { link: "CLAUDE.md" },
        "tools/run.sh": { exec: "#!/bin/sh\necho hi\n" },
        "docs/deep/nested.md": "n\n",
      },
      "one",
    );
    gh = await FakeGitHub.start(o.repo.dir);
  });
  after(() => gh.close());

  const get = (w: ReturnType<typeof world>, commit: string, dir: string, online = true) =>
    getRelease({
      home: w.home,
      github: online ? w.client : undefined,
      repo: gh.repo,
      tag: "v1.0.0",
      commit,
      message: "v1.0.0",
      date: "",
      dir,
    });

  it("extracts GitHub's tarball, strips its top folder, keeps it with its sha256; then installs from the kept copy", async () => {
    const w = world(gh);
    const dir = join(w.home, "app", ".slot.partial");
    const r = await get(w, c1, dir);
    assert.equal(r.from, "github");
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "fake\n");
    assert.equal(readFileSync(join(dir, "docs", "deep", "nested.md"), "utf8"), "n\n");
    assert.equal(readlinkSync(join(dir, "AGENTS.md")), "CLAUDE.md", "a symlink stays a symlink");
    assert.ok(statSync(join(dir, "tools", "run.sh")).mode & 0o100, "the executable bit survives");
    const kept = readDownload(w.home, gh.repo, c1);
    assert.equal(kept?.sha256, await sha256File(join(w.home, "releases", `${c1}.tar.gz`)));
    assert.deepEqual(gh.downloads, [`/${gh.repo}/legacy.tar.gz/${c1}`], "the tarball came from codeload");
    // Again: from the cache, no request at all.
    gh.requests.length = 0;
    gh.downloads.length = 0;
    const again = await get(w, c1, join(w.home, "app", ".again.partial"), false);
    assert.equal(again.from, "cache");
    assert.equal(readFileSync(join(w.home, "app", ".again.partial", "README.md"), "utf8"), "fake\n");
    assert.deepEqual([gh.requests, gh.downloads], [[], []]);
  });

  it("offline: the kept download, else a refusal; a kept tarball changed on disk is dropped, never installed", async () => {
    const w = world(gh);
    await assert.rejects(
      get(w, c1, join(w.home, "p1"), false),
      /GitHub can't be reached, and v1\.0\.0 isn't downloaded yet/,
    );
    await get(w, c1, join(w.home, "p2"));
    assert.equal((await get(w, c1, join(w.home, "p3"), false)).from, "cache");
    // One byte changed in the kept tarball: its sha256 no longer matches.
    const kept = join(w.home, "releases", `${c1}.tar.gz`);
    const b = readFileSync(kept);
    b[b.length - 1] = (b[b.length - 1] as number) ^ 1;
    writeFileSync(kept, b);
    await assert.rejects(
      get(w, c1, join(w.home, "p4"), false),
      /^Error: the kept download of v1\.0\.0 changed on disk \(its sha256 doesn't match\), and GitHub can't be reached$/,
    );
    assert.ok(!existsSync(join(w.home, "p4")), "nothing extracted");
    assert.equal(readDownload(w.home, gh.repo, c1), undefined, "dropped");
    assert.equal((await get(w, c1, join(w.home, "p5"))).from, "github");
  });

  it("no path escapes the slot: absolute paths, .., links outside, hard links and devices refuse the archive", async () => {
    const w = world(gh);
    const top = { name: "owner-fushi-abc1234/", type: "dir" as const };
    const refused = async (entries: TarEntry[], why: RegExp) => {
      gh.archive = makeTar([top, ...entries]);
      const dir = join(w.home, `slot-${Math.random()}`);
      await assert.rejects(get(w, c1, dir), (e: Error) => {
        assert.match(e.message, /^the release archive is refused: /);
        assert.match(e.message, why);
        return true;
      });
      assert.ok(!existsSync(dir), "nothing extracted");
      assert.equal(readDownload(w.home, gh.repo, c1), undefined, "nothing kept");
    };
    try {
      await refused([{ name: "/etc/passwd", content: "x" }], /\/etc\/passwd is an absolute path/);
      await refused([{ name: "owner-fushi-abc1234/../../x", content: "x" }], /goes up a folder/);
      await refused([{ name: "elsewhere/x", content: "x" }], /outside the archive's top folder/);
      await refused(
        [{ name: "owner-fushi-abc1234/out", type: "symlink", link: "../../outside" }],
        /the link out points outside the slot/,
      );
      await refused(
        [{ name: "owner-fushi-abc1234/sub/up", type: "symlink", link: "../../x" }],
        /the link sub\/up points outside the slot/,
      );
      await refused(
        [{ name: "owner-fushi-abc1234/abs", type: "symlink", link: "/etc" }],
        /the link abs points at an absolute path/,
      );
      await refused(
        [{ name: "owner-fushi-abc1234/hard", type: "hardlink", link: "owner-fushi-abc1234/README.md" }],
        /hard isn't a file, a folder or a symbolic link \(type "1"\)/,
      );
      await refused([{ name: "owner-fushi-abc1234/pipe", type: "fifo" }], /type "6"/);
      // A link that stays inside is fine.
      gh.archive = makeTar([
        top,
        { name: "owner-fushi-abc1234/sub/", type: "dir" },
        { name: "owner-fushi-abc1234/sub/in", type: "symlink", link: "../README.md" },
        { name: "owner-fushi-abc1234/README.md", content: "hi\n" },
      ]);
      const dir = join(w.home, "ok");
      await get(w, c1, dir);
      assert.equal(readFileSync(join(dir, "sub", "in"), "utf8"), "hi\n");
    } finally {
      gh.archive = undefined;
    }
  });

  it("the cache keeps the live version's, the previous one's and the newest one's", async () => {
    const w = world(gh);
    const commits: string[] = [];
    for (let i = 0; i < 5; i++) commits.push(await o.repo.commit({ "README.md": `v${i}\n` }, `c${i}`));
    const app = join(w.home, "app");
    mkdirSync(join(app, "live"), { recursive: true });
    writeFileSync(
      join(app, "live", ".fushi-release.json"),
      JSON.stringify({ commit: commits[0], describe: "v1.0.0" }),
    );
    symlinkSync(join(app, "live"), join(app, "current"));
    mkdirSync(join(w.home, "upgrades", "u1"), { recursive: true });
    writeFileSync(
      join(w.home, "upgrades", "u1", "state.json"),
      JSON.stringify({
        id: "u1",
        state: "promoted",
        switchedAt: "2026-11-18T00:00:00Z",
        from: { commit: commits[1] },
        to: { commit: commits[0] },
      }),
    );
    for (const [i, c] of commits.entries())
      await getRelease({
        home: w.home,
        github: w.client,
        repo: gh.repo,
        tag: `v1.0.${i}`,
        commit: c as string,
        message: "",
        date: "",
        dir: join(w.home, `d${i}`),
      });
    // v1.0.0 live, v1.0.1 previous, v1.0.4 the newest (and the one just downloaded).
    assert.deepEqual(
      listDownloads(w.home, gh.repo).map((d) => d.tag),
      ["v1.0.4", "v1.0.1", "v1.0.0"],
    );
    assert.ok(lstatSync(join(w.home, "releases")).isDirectory());
  });
});
