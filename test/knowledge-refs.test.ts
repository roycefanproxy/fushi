// Knowledge read from registered repos (walkthrough knowledge.md §2.8), on real temp repos: the read commit
// (the remote-tracking default branch, never a local branch or the working tree), tracked files only,
// missing repos and paths, several files under headings with repo-relative links, the content hash and the
// change notice once per file version, Keep and Make owner-only (the override), repos' own `knowledge`
// docs and their class, the service index (build, rebuild when the commit moves, word-boundary matches,
// lookups), the hints once per service per session, and what group sessions see.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { auditNotices } from "../src/core/audit/once.ts";
import { resolveRepo } from "../src/core/config/load.ts";
import { aclSchema, RepoEntry, type ResolvedRepo } from "../src/core/config/schema.ts";
import {
  classOverrides,
  KnowledgeAccess,
  KnowledgeMarks,
  KnowledgeRefs,
  type Library,
  parseDoc,
  readCommit,
  refFile,
  rewriteLinks,
  ServiceHints,
  ServiceIndex,
  standsAlone,
  type Viewer,
  valuesAt,
  visible,
} from "../src/core/knowledge/index.ts";
import { loadPacks, realSourceGit } from "../src/core/packs/index.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { git, TempRepo } from "./support/gitrepo.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";

const NOW = new Date("2026-11-20T10:00:00Z");
const OWNER = "lark:owner";
const DM = "lark:oc_dm";
const TEAM = "lark:oc_team";
const ACL = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: OWNER, tenantId: "lark:t1" },
  chats: [{ id: TEAM, kind: "team", mode: "mention", answer: "everyone", handle: "checkout-team" }],
});
const owner: Viewer = { profile: "owner", chatId: DM, outsideMembers: false };
const team: Viewer = { profile: "group", chatId: TEAM, handle: "checkout-team", outsideMembers: false };

const gitPort = realSourceGit({ secrets: () => new Map(), readOnly: true });

/** Points the repo's `origin/main` (as if fetched) at `commit`. */
async function pushed(r: TempRepo, commit: string): Promise<void> {
  await git(["update-ref", "refs/remotes/origin/main", commit], r.dir);
}

function repoOf(r: TempRepo, extra: Record<string, unknown> = {}): ResolvedRepo {
  const entry = RepoEntry.parse({
    id: "shop",
    gitDir: r.gitDir,
    defaultBranch: "main",
    worktreeDir: join(r.dir, ".worktrees"),
    allow: "read",
    ...extra,
  });
  return resolveRepo(entry, { persona: "fushi", personaDir: join(r.dir, "..", "persona") });
}

const SHOP: Record<string, string> = {
  "docs/regions.md":
    "---\nname: regions\n---\n# Regions\n\nThe map is in [the mapping](../data/map.yaml), see also [x](https://example.com/y) and [here](#top).\n",
  "data/map.yaml": "geo:\n  east:\n    - dc-east-1b\n",
  "docs/ops.md": "# Ops\n\nRestart the worker.\n",
  "knowledge/AGENTS.md":
    "---\ntitle: Shop knowledge\ndescription: Where the shop's docs live.\n---\n# Shop knowledge\n\n- [Orders](../services/orders/AGENTS.md)\n",
  "knowledge/internal.md": "# Internal\n\nOwner notes.\n",
  "services/orders/service.yaml": "items:\n  - id: acme.svc.orders\n  - id: acme.svc.orders_worker\n",
  "services/orders/AGENTS.md": "# Orders\n",
  "services/pay/service.json": '{"items": [{"id": "acme.svc.pay"}, {"id": "payments-gateway"}]}',
  "tools/service.yaml": "items:\n  - id: acme.svc.hidden\n",
};

const fromDoc = (h: string, body = ""): string => `---\n${h.trim()}\n---\n${body}`;

function packFiles(): Record<string, string> {
  return {
    "pack.yaml": "name: acme\nversion: 1.0.0\ndescription: Test pack.\n",
    "knowledge/index.md": [
      "# Acme",
      "- [Regions](regions.md): region names",
      "- [Ops](ops.md): ops",
      "- [Gone](gone.md): a repo that isn't there",
      "- [Missing](missing.md): a path that isn't there",
      "- [Draft](draft.md): an untracked file",
      "",
    ].join("\n"),
    "knowledge/regions.md": fromDoc(
      `
title: Regions
owner: platform team
class: group-safe
summary: Region names and the mapping.
link: https://code.example/shop/docs/regions.md
from: { repo: shop, paths: [docs/regions.md, data/map.yaml] }`,
      "Local note: east is the primary region.\n",
    ),
    "knowledge/ops.md": fromDoc(`
title: Ops
owner: platform team
class: owner-only
from: { repo: shop, paths: [docs/ops.md] }`),
    "knowledge/gone.md": fromDoc(`
title: Gone
owner: platform team
class: group-safe
from: { repo: nope, paths: [README.md] }`),
    "knowledge/missing.md": fromDoc(`
title: Missing
owner: platform team
class: group-safe
from: { repo: shop, paths: [docs/none.md] }`),
    "knowledge/draft.md": fromDoc(`
title: Draft
owner: platform team
class: group-safe
from: { repo: shop, paths: [docs/draft.md] }`),
  };
}

interface World {
  shop: TempRepo;
  repo: ResolvedRepo;
  db: Db;
  load: ReturnType<typeof loadPacks>;
  refs: KnowledgeRefs;
  access: KnowledgeAccess;
  texts: string[];
  cards: Array<OutboundMessage & { form: "approval" }>;
  edits: OutboundMessage[];
  lib(): Library;
}

let seq = 0;
/** A world; with `after`, the next fushid start of that one: its repo and registry, a fresh KnowledgeRefs. */
async function world(o: { repo?: Record<string, unknown>; after?: World } = {}): Promise<World> {
  const shop = o.after?.shop ?? (await TempRepo.create("fushi-kr-"));
  if (!o.after) await pushed(shop, await shop.commit(SHOP, "first"));
  const repo = o.after?.repo ?? repoOf(shop, o.repo ?? {});
  const home = tempPacks();
  writePack(home, "acme", packFiles());
  const load = loadPacks({
    names: ["acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(),
    secrets: [],
    identifiers: IDENTIFIERS,
    now: () => NOW,
  });
  const db = o.after?.db ?? openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-kr-db-")), "r.sqlite"));
  const audit = new AuditLog(db);
  const texts: string[] = [];
  const cards: World["cards"] = [];
  const edits: OutboundMessage[] = [];
  let n = 0;
  const refs = new KnowledgeRefs({
    db,
    audit,
    git: gitPort,
    repos: () => [repo],
    checks: () => ({ secrets: ["hunter2-secret"], identifiers: IDENTIFIERS }),
    owner: {
      send: async (m) => {
        if (m.form === "text") texts.push(m.text);
        return { ok: true, sent: { chatId: DM, messageId: `om_t${++n}` } };
      },
      sendCard: async (build) => {
        cards.push(build(DM) as OutboundMessage & { form: "approval" });
        return { ok: true, sent: { chatId: DM, messageId: `om_c${++n}` } };
      },
    },
    out: {
      edit: async (chatId, messageId, msg) => {
        edits.push(msg);
        return { ok: true, sent: { chatId, messageId } };
      },
    },
    ownerId: () => OWNER,
    now: () => NOW,
    newId: () => `kn${++seq}`,
    commitTtlMs: 0,
    notices: auditNotices(db, audit),
  });
  const access = new KnowledgeAccess({
    library: () => load.library,
    marks: new KnowledgeMarks(db),
    audit,
    acl: () => ACL,
    refs,
  });
  await access.prepare();
  return { shop, repo, db, load, refs, access, texts, cards, edits, lib: () => access.library() };
}

const read = (w: World, doc: string, profile: "owner" | "group" = "owner") =>
  w.access.read("s1", profile, profile === "owner" ? DM : TEAM, { doc });

describe("docs from a repo (§2.8)", () => {
  it("parses `from`, refuses `updated` with it, keeps title, summary, class and kind", () => {
    const ok = parseDoc(
      "acme",
      "r.md",
      fromDoc("title: R\nowner: o\nclass: group-safe\nkind: reference\nfrom: { repo: shop, paths: [a.md] }"),
      { secrets: [], identifiers: [], today: "2026-11-20" },
    );
    assert.ok(ok.ok);
    assert.deepEqual(ok.doc.from, { repo: "shop", paths: ["a.md"] });
    assert.equal(ok.doc.class, "group-safe");
    const bad = parseDoc(
      "acme",
      "r.md",
      fromDoc("title: R\nowner: o\nupdated: 2026-11-01\nfrom: { repo: shop, paths: [a.md] }"),
      { secrets: [], identifiers: [], today: "2026-11-20" },
    );
    assert.equal(bad.ok, false);
    const dotdot = parseDoc(
      "acme",
      "r.md",
      fromDoc("title: R\nowner: o\nfrom: { repo: shop, paths: [../etc/passwd] }"),
      { secrets: [], identifiers: [], today: "2026-11-20" },
    );
    assert.equal(dotdot.ok, false);
  });

  it("reads the remote-tracking default branch: never a local commit or an uncommitted edit", async () => {
    const w = await world();
    const at = await readCommit(gitPort, w.repo);
    assert.equal(at, await git(["rev-parse", "refs/remotes/origin/main"], w.shop.dir));
    // A local commit not fetched from the remote, and a working-tree edit on top: neither is served.
    await w.shop.commit({ "docs/regions.md": "# Regions\n\nLOCAL COMMIT\n" }, "local");
    writeFileSync(join(w.shop.dir, "data/map.yaml"), "geo:\n  WORKTREE-EDIT: []\n");
    await w.access.prepare();
    const r = read(w, "acme/regions");
    assert.ok(r.text.includes("dc-east-1b"));
    assert.ok(!r.text.includes("LOCAL COMMIT"));
    assert.ok(!r.text.includes("WORKTREE-EDIT"));
    assert.match(r.text, new RegExp(`from shop at ${at?.slice(0, 12)}`));
  });

  it("concatenates the paths under headings, the note first, front matter dropped, links made repo-relative", async () => {
    const w = await world();
    const r = read(w, "acme/regions");
    const text = r.text;
    assert.ok(
      text.indexOf("Local note: east is the primary region.") < text.indexOf("# shop:docs/regions.md"),
    );
    assert.ok(text.indexOf("# shop:docs/regions.md") < text.indexOf("# shop:data/map.yaml"));
    assert.ok(!text.includes("name: regions"), "the file's front matter is left out");
    assert.match(text, /\[the mapping\]\(data\/map\.yaml\)/);
    assert.match(text, /\[x\]\(https:\/\/example\.com\/y\)/);
    assert.match(text, /\[here\]\(#top\)/);
    assert.match(text, /```yaml\n\s+\d+\s+geo:/);
    const d = w.lib().get("acme/regions");
    assert.equal(d?.title, "Regions");
    assert.equal(d?.summary, "Region names and the mapping.");
    assert.match(d?.updated ?? "", /^\d{4}-\d{2}-\d{2}$/);
    // Searchable by the files' content, like any doc.
    const s = w.access.search("s1", "group", TEAM, { query: "dc-east-1b" });
    assert.match(s.text, /acme\/regions/);
  });

  it("a missing repo, a missing path or an untracked file: the doc is unavailable, the owner told once, the pack loads", async () => {
    const w = await world();
    writeFileSync(join(w.shop.dir, "docs/draft.md"), "# Draft\n\nnot committed\n");
    await w.access.prepare();
    assert.equal(w.load.refused.length, 0);
    for (const id of ["acme/gone", "acme/missing", "acme/draft"]) {
      const r = read(w, id);
      assert.equal(r.isError, false);
      assert.match(r.text, /unavailable/);
    }
    assert.ok(!read(w, "acme/draft").text.includes("not committed"));
    assert.ok(w.texts.some((t) => /acme\/gone .*unavailable: repo nope isn't registered/.test(t)));
    assert.ok(w.texts.some((t) => /acme\/missing .*docs\/none\.md isn't a file/.test(t)));
    const before = w.texts.length;
    await w.access.prepare();
    await w.access.prepare();
    assert.equal(w.texts.length, before, "one notice per doc and reason");
    assert.match(read(w, "acme/regions").text, /dc-east-1b/, "the other docs still read");
  });

  it("an unavailable or demoted doc is told once across restarts and commit moves; resolved, then back, again", async () => {
    const w = await world();
    const told = (x: World, re: RegExp) => x.texts.filter((t) => re.test(t)).length;
    const missing = /acme\/missing .*docs\/none\.md isn't a file/;
    const demoted = /acme\/regions: loaded as owner-only/;
    assert.equal(told(w, missing), 1);
    await pushed(
      w.shop,
      await w.shop.commit({ "docs/regions.md": "# Regions\n\nUser 69549232117221959.\n" }),
    );
    await w.access.prepare();
    assert.equal(told(w, demoted), 1);
    // The next start: the same problems, nothing told.
    const w2 = await world({ after: w });
    assert.equal(told(w2, missing), 0, "the same reason at the next start");
    assert.equal(told(w2, demoted), 0);
    // The commit moves, the problems the same: nothing.
    await pushed(w.shop, await w.shop.commit({ "docs/other.md": "moved\n" }));
    await w2.access.prepare();
    assert.deepEqual(w2.texts, [], "a commit move with the same problems");
    // Resolved, then back at the next start: told again.
    await pushed(
      w.shop,
      await w.shop.commit({ "docs/none.md": "now here\n", "docs/regions.md": "# Regions\n" }),
    );
    await w2.access.prepare();
    await pushed(
      w.shop,
      await w.shop.commit({
        "docs/none.md": null,
        "docs/regions.md": "# Regions\n\nUser 69549232117221959.\n",
      }),
    );
    const w3 = await world({ after: w });
    assert.equal(told(w3, missing), 1, "a missing file back");
    assert.equal(told(w3, demoted), 1, "a demotion back");
  });

  it("resolves relative links against the file's repo path", () => {
    const t = rewriteLinks(
      '[a](../y.md#z) [b](c.md "t") [c](../../../out.md) [d](/root.md) [e](mailto:x@example.com)\n[ref]: ./r.md\n',
      "a/b/x.md",
    );
    assert.equal(
      t,
      '[a](a/y.md#z) [b](a/b/c.md "t") [c](../../../out.md) [d](root.md) [e](mailto:x@example.com)\n[ref]: a/b/r.md\n',
    );
  });

  it("the content checks read the files, not fushid's headings; a long numeric ID in a file demotes the doc", async () => {
    const w = await world();
    const c = await w.shop.commit({ "docs/regions.md": "# Regions\n\nNo IDs here.\n" });
    await pushed(w.shop, c);
    await w.access.prepare();
    const d = w.lib().get("acme/regions");
    // Whatever digits the commit's hash starts with (its heading shows 12), the doc stays group-safe.
    assert.equal(d?.class, "group-safe");
    const c2 = await w.shop.commit({ "docs/regions.md": "# Regions\n\nExample user 69549232117221959.\n" });
    await pushed(w.shop, c2);
    await w.access.prepare();
    assert.equal(w.lib().get("acme/regions")?.class, "owner-only");
    assert.ok(w.texts.some((t) => /acme\/regions: loaded as owner-only \(a long numeric ID/.test(t)));
  });

  it("a file holding a known secret makes the doc unavailable", async () => {
    const w = await world();
    const c = await w.shop.commit({ "docs/ops.md": "# Ops\n\ntoken hunter2-secret\n" });
    await pushed(w.shop, c);
    await w.access.prepare();
    assert.match(read(w, "acme/ops").text, /unavailable: its files hold a known secret value/);
  });
});

describe("the change notice and the override (§2.8)", () => {
  it("records each file's hash when first served; a change is served at once, with one card per version", async () => {
    const w = await world();
    await w.access.prepare();
    assert.equal(
      refFile(w.db, "acme/regions", "data/map.yaml"),
      undefined,
      "nothing recorded before a serve",
    );
    read(w, "acme/regions", "group");
    const row = refFile(w.db, "acme/regions", "data/map.yaml");
    assert.ok(row);
    const c2 = await w.shop.commit({
      "data/map.yaml": "geo:\n  east:\n    - dc-east-1b\n    - dc-east-2a\n",
    });
    await pushed(w.shop, c2);
    await w.access.prepare();
    await w.refs.idle();
    // Non-blocking: the group reads the new version at once.
    assert.match(read(w, "acme/regions", "group").text, /dc-east-2a/);
    assert.equal(w.cards.length, 1);
    const card = w.cards[0];
    assert.equal(
      card?.summary,
      "Knowledge doc «Regions» changed upstream (`data/map.yaml`), still group-safe?",
    );
    assert.match(card?.reasons[0] ?? "", /Diff: 1 file changed, 1 insertion/);
    assert.ok(card?.reasons.some((x) => x.includes("https://code.example/shop/docs/regions.md")));
    assert.deepEqual(
      card?.buttons.map((b) => b.label),
      ["Keep", "Make owner-only"],
    );
    // No nagging: more serves and reads of the same version add nothing.
    read(w, "acme/regions", "group");
    await w.access.prepare();
    w.access.search("s2", "group", TEAM, { query: "dc-east-2a" });
    await w.refs.idle();
    assert.equal(w.cards.length, 1);
    // A newer version: one more card; the older one is superseded.
    const c3 = await w.shop.commit({ "data/map.yaml": "geo:\n  east: [dc-east-3c]\n" });
    await pushed(w.shop, c3);
    await w.access.prepare();
    await w.refs.idle();
    assert.equal(w.cards.length, 2);
    await w.refs.click({ noticeId: card?.token.refId as string, choice: "keep", by: OWNER });
    assert.match(JSON.stringify(w.edits.at(-1)), /A newer change has its own card/);
  });

  it("Keep moves the recorded version on; Make owner-only writes the override and groups lose the doc", async () => {
    const w = await world();
    read(w, "acme/regions");
    const c2 = await w.shop.commit({ "docs/regions.md": "# Regions\n\nNew text.\n" });
    await pushed(w.shop, c2);
    await w.access.prepare();
    await w.refs.idle();
    const first = w.cards.at(-1);
    await w.refs.click({ noticeId: first?.token.refId as string, choice: "keep", by: OWNER });
    assert.equal(refFile(w.db, "acme/regions", "docs/regions.md")?.commit_sha, c2);
    assert.match(JSON.stringify(w.edits.at(-1)), /Kept/);
    assert.equal(visible(w.lib().get("acme/regions") as never, team), true);
    const c3 = await w.shop.commit({ "docs/regions.md": "# Regions\n\nNewer text.\n" });
    await pushed(w.shop, c3);
    await w.access.prepare();
    await w.refs.idle();
    const second = w.cards.at(-1);
    assert.notEqual(second?.token.refId, first?.token.refId);
    await w.refs.click({ noticeId: second?.token.refId as string, choice: "owner_only", by: OWNER });
    assert.equal(classOverrides(w.db).get("acme/regions"), "owner-only");
    assert.equal(read(w, "acme/regions", "group").text, "No doc acme/regions.");
    assert.equal(read(w, "acme/regions").isError, false, "the owner still reads it");
    // A tap on an answered card does nothing more.
    await w.refs.click({ noticeId: second?.token.refId as string, choice: "keep", by: OWNER });
    assert.equal(classOverrides(w.db).get("acme/regions"), "owner-only");
  });

  it("/fushi knowledge lists the overrides; reset takes one back and groups read the doc again, audited", async () => {
    const w = await world();
    assert.equal(
      w.refs.command([], OWNER),
      "No knowledge overrides: every doc reads with its own class. A change notice's Make owner-only sets one.",
    );
    read(w, "acme/regions");
    const c2 = await w.shop.commit({ "docs/regions.md": "# Regions\n\nNew text.\n" });
    await pushed(w.shop, c2);
    await w.access.prepare();
    await w.refs.idle();
    const card = w.cards.at(-1);
    await w.refs.click({ noticeId: card?.token.refId as string, choice: "owner_only", by: OWNER });
    assert.match(JSON.stringify(w.edits.at(-1)), /`\/fushi knowledge reset acme\/regions` undoes it/);
    assert.equal(read(w, "acme/regions", "group").text, "No doc acme/regions.");
    assert.deepEqual(w.refs.command(["overrides"], OWNER).split("\n"), [
      "Knowledge overrides (set by your Make owner-only on a change notice):",
      "1. `acme/regions` · owner-only since 2026-11-20 10:00 · its own class: group-safe",
      "`/fushi knowledge reset <n>` takes one back: the doc reads with its own class again.",
    ]);
    assert.equal(
      w.refs.command(["reset", "2"], OWNER),
      "No override numbered 2. `/fushi knowledge overrides` lists them.",
    );
    assert.equal(
      w.refs.command(["reset", "acme/nope"], OWNER),
      "No override for `acme/nope`. `/fushi knowledge overrides` lists them.",
    );
    assert.match(w.refs.command(["reset"], OWNER), /^Usage: `\/fushi knowledge overrides`/);
    assert.equal(
      w.refs.command(["reset", "1"], OWNER),
      "Reset: `acme/regions` reads with its own class again (group-safe).",
    );
    assert.equal(classOverrides(w.db).has("acme/regions"), false);
    assert.equal(read(w, "acme/regions", "group").isError, false, "the group reads it again");
    assert.equal(visible(w.lib().get("acme/regions") as never, team), true);
    const audits = w.db
      .prepare("SELECT actor, decision, refs FROM audit WHERE kind = 'knowledge.override_reset'")
      .all() as Array<{ actor: string; decision: string; refs: string }>;
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.actor, OWNER);
    assert.equal(audits[0]?.decision, "removed");
    assert.deepEqual(
      { ...JSON.parse(audits[0]?.refs ?? "{}"), setAt: undefined },
      { doc: "acme/regions", class: "owner-only", notice: card?.token.refId, setAt: undefined },
    );
    // By id too; a second reset finds nothing.
    assert.match(w.refs.command(["reset", "acme/regions"], OWNER), /^No override for `acme\/regions`/);
  });

  it("an owner-only doc's change asks nothing", async () => {
    const w = await world();
    read(w, "acme/ops");
    const c2 = await w.shop.commit({ "docs/ops.md": "# Ops\n\nRestart both workers.\n" });
    await pushed(w.shop, c2);
    await w.access.prepare();
    assert.match(read(w, "acme/ops").text, /both workers/);
    await w.refs.idle();
    assert.equal(w.cards.length, 0);
    assert.equal(refFile(w.db, "acme/ops", "docs/ops.md")?.commit_sha, c2);
  });
});

describe("a repo's own knowledge docs (§2.8)", () => {
  it("owner-only unless marked group-safe, titled from the file, listed in the index", async () => {
    const w = await world({
      repo: { knowledge: [{ path: "knowledge/AGENTS.md", class: "group-safe" }, "knowledge/internal.md"] },
    });
    const lib = w.lib();
    const entry = lib.get("repo/shop/knowledge/AGENTS");
    assert.equal(entry?.title, "Shop knowledge");
    assert.equal(entry?.summary, "Where the shop's docs live.");
    assert.equal(entry?.class, "group-safe");
    assert.match(
      read(w, "repo/shop/knowledge/AGENTS", "group").text,
      /\[Orders\]\(services\/orders\/AGENTS\.md\)/,
    );
    assert.equal(lib.get("repo/shop/knowledge/internal")?.class, "owner-only");
    assert.equal(
      read(w, "repo/shop/knowledge/internal", "group").text,
      "No doc repo/shop/knowledge/internal.",
    );
    const index = lib.index(team);
    assert.match(index, /## repo shop\n- \[Shop knowledge\]\(knowledge\/AGENTS\.md\)/);
    assert.ok(!index.includes("internal.md"));
    assert.match(lib.index(owner), /internal\.md/);
  });

  it("a pack may not be named `repo`", () => {
    const home = tempPacks();
    writePack(home, "repo", { "pack.yaml": "name: repo\nversion: 1.0.0\ndescription: x\n" });
    const l = loadPacks({
      names: ["repo"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: new Set(),
      handles: new Set(),
      secrets: [],
      identifiers: [],
    });
    assert.match(l.refused[0]?.reason ?? "", /reserved/);
  });
});

describe("the service index (§2.8)", () => {
  const services = { files: "services/**/service.{yaml,json}", name: "items[].id" };

  it("maps each name to the folder holding its file, at the read commit, and rebuilds when it moves", async () => {
    const shop = await TempRepo.create("fushi-svc-");
    await pushed(shop, await shop.commit(SHOP));
    const repo = repoOf(shop, { services });
    const index = new ServiceIndex({ git: gitPort, repos: () => [repo], commitTtlMs: 0 });
    await index.refresh(true);
    assert.deepEqual(
      index.entries("acme.svc.orders").map((e) => [e.repo, e.folder, e.agents]),
      [["shop", "services/orders", "services/orders/AGENTS.md"]],
    );
    assert.equal(index.entries("acme.svc.pay")[0]?.folder, "services/pay");
    assert.equal(index.entries("acme.svc.pay")[0]?.agents, undefined);
    assert.equal(index.entries("payments-gateway").length, 1, "a name off the common prefix");
    assert.equal(index.entries("acme.svc.hidden").length, 0, "outside the glob");
    // A local commit isn't read; a fetched one is.
    await shop.commit({ "services/cart/service.yaml": "items:\n  - id: acme.svc.cart\n" });
    await index.refresh(true);
    assert.equal(index.entries("acme.svc.cart").length, 0);
    await pushed(shop, await git(["rev-parse", "HEAD"], shop.dir));
    await index.refresh(true);
    assert.equal(index.entries("acme.svc.cart")[0]?.folder, "services/cart");
  });

  it("matches whole names only", () => {
    assert.deepEqual(valuesAt({ items: [{ id: "a" }, { id: "b" }, {}] }, "items[].id"), ["a", "b"]);
    const t = "x acme.svc.orders_v2 acme.svc.orders. (acme.svc.pay) sub.acme.svc.cart acme.svc.cart.v2";
    assert.equal(standsAlone(t, t.indexOf("acme.svc.orders."), "acme.svc.orders".length), true);
    assert.equal(standsAlone(t, t.indexOf("acme.svc.cart"), "acme.svc.cart".length), false);
  });

  it("hints once per service per session, from messages and tool arguments; lookups by name and prefix", async () => {
    const shop = await TempRepo.create("fushi-svc-");
    await pushed(shop, await shop.commit(SHOP));
    const repo = repoOf(shop, {
      services,
      knowledge: [{ path: "knowledge/AGENTS.md", class: "group-safe" }, "knowledge/internal.md"],
    });
    const index = new ServiceIndex({ git: gitPort, repos: () => [repo], commitTtlMs: 0 });
    await index.refresh(true);
    const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-svc-db-")), "r.sqlite"));
    const vis = new Map([
      ["repo/shop/knowledge/AGENTS", "group-safe"],
      ["repo/shop/knowledge/internal", "owner-only"],
    ]);
    const hints = new ServiceHints({
      db,
      index,
      repos: () => [repo],
      docVisible: (id, profile) => profile === "owner" || vis.get(id) === "group-safe",
    });
    assert.deepEqual(
      index.match("is acme.svc.orders_v2 or acme.svc.orders_worker down? also sub.acme.svc.pay"),
      ["acme.svc.orders_worker"],
    );
    const first = hints.hints("s1", "owner", DM, "errors in acme.svc.orders since 10:00");
    assert.equal(first.length, 1);
    assert.equal(
      first[0],
      "`acme.svc.orders` is in `shop:services/orders`; its docs: `services/orders/AGENTS.md` (code_read in shop), `knowledge/AGENTS.md` (knowledge_read repo/shop/knowledge/AGENTS), `knowledge/internal.md` (knowledge_read repo/shop/knowledge/internal).",
    );
    assert.deepEqual(hints.hints("s1", "owner", DM, '{"service":"acme.svc.orders"}'), [], "once per session");
    assert.equal(hints.hints("s2", "owner", DM, "acme.svc.orders").length, 1, "another session gets it");
    const group = hints.hints("s3", "group", TEAM, "@FUSHI is acme.svc.orders ok?");
    assert.ok(!group[0]?.includes("code_read"), "no code reads suggested to a group");
    assert.ok(group[0]?.includes("(knowledge_read repo/shop/knowledge/AGENTS)"));
    assert.ok(
      group[0]?.includes("`knowledge/internal.md`") &&
        !group[0]?.includes("knowledge_read repo/shop/knowledge/internal"),
    );
    assert.deepEqual(hints.hints("s4", "coding", DM, "acme.svc.orders"), []);
    const exact = hints.lookup("owner", DM, { name: "acme.svc.pay" });
    assert.match(exact.text, /`acme\.svc\.pay` is in `shop:services\/pay`/);
    const prefix = hints.lookup("group", TEAM, { name: "acme.svc.ord" });
    assert.match(
      prefix.text,
      /Starting with "acme\.svc\.ord":\n- `acme\.svc\.orders`: `shop:services\/orders`/,
    );
    assert.match(prefix.text, /acme\.svc\.orders_worker/);
    assert.match(hints.lookup("owner", DM, { name: "zzz.none" }).text, /no service is named/);
    assert.equal(hints.lookup("owner", DM, { name: "a b" }).isError, true);
  });
});
