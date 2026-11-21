// T14: the knowledge library (walkthrough knowledge.md journeys b–e, j; §2.3–2.6): who sees which doc, the
// search and read tools' output (citations), caps and refusals, the filtered index, the privileged-read
// marks and the approval rule for posts; and the property that a group session never gets an owner-only
// doc, or a restricted doc outside its audience or in a chat with outside members, by any call.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { type Doc, parseDoc } from "../src/core/knowledge/doc.ts";
import {
  KnowledgeAccess,
  KnowledgeMarks,
  Library,
  type PackIndex,
  postApprovalReason,
  type Viewer,
  visible,
} from "../src/core/knowledge/index.ts";
import { loadPacks } from "../src/core/packs/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { acmeFiles, BUNDLED, doc, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";

const NOW = new Date("2026-11-13T10:00:00Z");

function library(): Library {
  const home = tempPacks();
  writePack(home, "acme", acmeFiles());
  return loadPacks({
    names: ["git", "knowledge", "acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: new Set(Object.values(FUSHI_TOOLS).flat()),
    handles: new Set(["sec-gateway-incident"]),
    secrets: [],
    identifiers: IDENTIFIERS,
    now: () => NOW,
  }).library;
}

const owner: Viewer = { profile: "owner", chatId: "lark:oc_dm", outsideMembers: false };
const sec: Viewer = {
  profile: "group",
  chatId: "lark:oc_sec",
  handle: "sec-gateway-incident",
  outsideMembers: false,
};
const team: Viewer = {
  profile: "group",
  chatId: "lark:oc_team",
  handle: "checkout-team",
  outsideMembers: false,
};
const plain: Viewer = { profile: "group", chatId: "lark:oc_x", outsideMembers: false };
const coding: Viewer = { profile: "coding", chatId: "lark:oc_dm", outsideMembers: false };

describe("who sees which doc (§2.3)", () => {
  const lib = library();
  const ids = (v: Viewer) =>
    lib
      .all()
      .filter((d) => visible(d, v))
      .map((d) => d.id)
      .sort();
  it("owner: every doc; a group: group-safe, and restricted for its handle; coding: none", () => {
    assert.equal(ids(owner).length, 6);
    assert.deepEqual(ids(team), [
      "acme/glossary/terms",
      "acme/runbooks/checkout-5xx",
      "acme/runbooks/refund-retries",
    ]);
    assert.deepEqual(ids(sec), [...ids(team), "acme/security/gateway-auth-bypass"].sort());
    assert.deepEqual(ids(plain), ids(team));
    assert.deepEqual(ids(coding), []);
  });
  it("e.2′ never a restricted doc where members from outside your organisation are, even when listed", () => {
    assert.ok(!ids({ ...sec, outsideMembers: true }).includes("acme/security/gateway-auth-bypass"));
  });
});

describe("knowledge_search and knowledge_read (journeys b–e)", () => {
  const lib = library();
  it("b.3 the owner's search: ids, titles, dates, class, matching lines, how to cite", () => {
    const r = lib.search("refund retry", undefined, owner);
    assert.ok(r.ok);
    const lines = r.text.split("\n");
    assert.equal(lines[0], '[docs] 2 docs match "refund retry"');
    assert.equal(
      lines[1],
      '1. acme/runbooks/refund-retries · "Refund job retries" · updated 2026-09-14 · owner payments oncall · group-safe',
    );
    assert.equal(lines[2], "   Summary: When the refund job retries and how to tell it's stuck.");
    assert.equal(lines[3], "   L3: The job retries 3 times, after 1, 5 and 30 minutes.");
    assert.match(lines.at(-1) ?? "", /cite its title and updated date/);
  });
  it("b.5 a read: the header line to cite, numbered lines", () => {
    const r = lib.read("acme/runbooks/checkout-5xx", undefined, undefined, team);
    assert.ok(r.ok);
    assert.deepEqual(r.text.split("\n"), [
      'acme/runbooks/checkout-5xx · "Checkout 5xx" · updated 2026-10-30 · owner checkout team · group-safe · https://docs.example/runbooks/checkout-5xx',
      "   1  # Steps",
      "   2  ",
      "   3  1. Check whether it's one region.",
      "   4  2. If so, fail over.",
    ]);
    const part = lib.read("acme/runbooks/checkout-5xx", 3, 3, team);
    assert.ok(part.ok && part.text.endsWith("   3  1. Check whether it's one region."));
  });
  it("search ranks title over body, then the newest; CJK by substring", () => {
    const r = lib.search("checkout", undefined, owner);
    assert.ok(r.ok);
    assert.equal(r.docs[0]?.id, "acme/runbooks/checkout-5xx");
    const cjk = lib.search("退款", undefined, team);
    assert.ok(cjk.ok);
    assert.deepEqual(
      cjk.docs.map((d) => d.id),
      ["acme/glossary/terms"],
    );
    const title = lib.search("术语", undefined, team);
    assert.ok(title.ok && title.docs[0]?.id === "acme/glossary/terms");
  });
  it("d every word must match; the owner-only postmortem isn't searched in a group, and reads as unknown", () => {
    const grp = lib.search("refund outage root cause", undefined, team);
    assert.ok(grp.ok);
    assert.equal(grp.text, '[docs] no doc matches "refund outage root cause"');
    assert.deepEqual(lib.read("acme/incidents/2026-10-refunds", undefined, undefined, team), {
      ok: false,
      reason: "No doc acme/incidents/2026-10-refunds.",
    });
    assert.deepEqual(lib.read("acme/incidents/nope", undefined, undefined, team), {
      ok: false,
      reason: "No doc acme/incidents/nope.",
    });
    const own = lib.search("root cause", undefined, owner);
    assert.ok(own.ok && own.docs[0]?.id === "acme/incidents/2026-10-refunds");
  });
  it("e restricted: the security group reads it; another group gets No doc", () => {
    const r = lib.read("acme/security/gateway-auth-bypass", undefined, undefined, sec);
    assert.ok(r.ok);
    assert.match(
      r.text,
      /^acme\/security\/gateway-auth-bypass · "Gateway auth bypass" · updated 2026-11-10 · owner security oncall · restricted$/m,
    );
    assert.deepEqual(lib.read("acme/security/gateway-auth-bypass", undefined, undefined, team), {
      ok: false,
      reason: "No doc acme/security/gateway-auth-bypass.",
    });
    assert.ok(lib.search("gateway auth bypass", undefined, team).ok);
    const own = lib.read("acme/security/gateway-auth-bypass", undefined, undefined, owner);
    assert.ok(own.ok && own.text.includes("restricted to sec-gateway-incident"));
    assert.deepEqual(
      lib.read("acme/security/token-rotation", undefined, undefined, sec),
      {
        ok: false,
        reason: "No doc acme/security/token-rotation.",
      },
      "the typo'd audience serves no group",
    );
  });
  it("j calls that don't count", () => {
    assert.deepEqual(lib.read("../../secrets/fushi", undefined, undefined, owner), {
      ok: false,
      reason: "bad doc id: use an id from knowledge_search or the index",
    });
    for (const bad of ["/etc/passwd", "acme/../x", "acme//x", "x".repeat(201)])
      assert.equal(lib.read(bad, undefined, undefined, owner).ok, false, bad);
    assert.deepEqual(lib.search("a\nb", undefined, owner), {
      ok: false,
      reason: "query: one line, no newlines",
    });
    assert.equal(lib.search("x".repeat(201), undefined, owner).ok, false);
    assert.deepEqual(lib.search("x", 11, owner), { ok: false, reason: "limit: a whole number from 1 to 10" });
    assert.deepEqual(lib.read("acme/runbooks/checkout-5xx", 900, undefined, owner), {
      ok: false,
      reason: "acme/runbooks/checkout-5xx has 4 lines",
    });
    assert.equal(lib.read("acme/runbooks/checkout-5xx", 3, 2, owner).ok, false);
  });
  it("caps: a read stops at 400 lines with a note naming where to go on", () => {
    const big = parseDoc(
      "p",
      "big.md",
      doc(
        { title: "Big", owner: "x", updated: "2026-01-01", class: "group-safe" },
        Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join("\n"),
      ),
      { secrets: [], identifiers: [], today: "2026-11-13" },
    );
    assert.ok(big.ok);
    const r = new Library([big.doc]).read("p/big", undefined, undefined, owner);
    assert.ok(r.ok);
    const lines = r.text.split("\n");
    assert.equal(lines.length, 402);
    assert.match(lines.at(-1) ?? "", /^\[cut at 400 lines .*: read on with startLine 401\]$/);
  });
  it("search returns at most `limit` docs", () => {
    const docs = Array.from({ length: 12 }, (_, i) => {
      const p = parseDoc(
        "p",
        `d${i}.md`,
        doc({ title: `Retry ${i}`, owner: "x", updated: "2026-01-01", class: "group-safe" }, "retry"),
        {
          secrets: [],
          identifiers: [],
          today: "2026-11-13",
        },
      );
      assert.ok(p.ok);
      return p.doc;
    });
    const lib12 = new Library(docs);
    const r5 = lib12.search("retry", undefined, team);
    const r10 = lib12.search("retry", 10, team);
    assert.ok(r5.ok && r10.ok);
    assert.equal(r5.docs.length, 5);
    assert.equal(r10.docs.length, 10);
  });
});

describe("h. a doc edited while fushid runs", () => {
  it("the tools serve the version loaded at start until a restart", () => {
    const home = tempPacks();
    const dir = writePack(home, "acme", acmeFiles());
    const opts = {
      names: ["acme"],
      bundledDir: BUNDLED,
      homeDir: home,
      reservedTools: new Set<string>(),
      handles: new Set<string>(),
      secrets: [],
      identifiers: IDENTIFIERS,
      now: () => NOW,
    };
    const lib = loadPacks(opts).library;
    const file = join(dir, "knowledge", "runbooks", "checkout-5xx.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("fail over", "page the owner"));
    const r = lib.read("acme/runbooks/checkout-5xx", undefined, undefined, owner);
    assert.ok(r.ok && r.text.includes("fail over") && !r.text.includes("page the owner"));
    const restarted = loadPacks(opts).library.read("acme/runbooks/checkout-5xx", undefined, undefined, owner);
    assert.ok(restarted.ok && restarted.text.includes("page the owner"));
  });
});

describe("the index (§2.4)", () => {
  const lib = library();
  it("the owner reads every pack's index as written, under its pack's heading", () => {
    const r = lib.read("index", undefined, undefined, owner);
    assert.ok(r.ok);
    assert.ok(r.text.startsWith("[docs] the knowledge index\n## acme\n# Payments knowledge"));
    assert.ok(r.text.includes("Refund outage, October"));
  });
  it("a group: only headings with a line it may see, and those lines", () => {
    const r = lib.read("index", undefined, undefined, team);
    assert.ok(r.ok);
    assert.deepEqual(r.text.split("\n"), [
      "[docs] the knowledge index",
      "## acme",
      "# Payments knowledge",
      "## Runbooks",
      "- [Refund job retries](runbooks/refund-retries.md): the refund job is stuck or retrying",
      "- [Checkout 5xx](runbooks/checkout-5xx.md): checkout errors spike",
      "## Glossary",
      "- [支付术语](glossary/terms.md): 术语表",
    ]);
    const s = lib.read("index", undefined, undefined, sec);
    assert.ok(
      s.ok && s.text.includes("## Security\n- [Gateway auth bypass]") && !s.text.includes("Token rotation"),
    );
  });
});

describe("property: a group never gets a doc it may not see", () => {
  const HANDLES = ["sec-a", "sec-b", "team-c"];
  const WORDS = ["retry", "refund", "gateway", "outage", "rotation", "支付", "root"];
  const docArb = fc.record({
    cls: fc.constantFrom("group-safe", "restricted", "owner-only" as const),
    audience: fc.subarray(HANDLES, { minLength: 1 }),
    words: fc.subarray(WORDS, { minLength: 1 }),
  });
  it("search, read and the index, over random libraries, viewers, queries and ids", () => {
    fc.assert(
      fc.property(
        fc.array(docArb, { minLength: 1, maxLength: 12 }),
        fc.record({
          handle: fc.option(fc.constantFrom(...HANDLES), { nil: undefined }),
          outside: fc.boolean(),
        }),
        fc.array(fc.subarray(WORDS, { minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 5 }),
        fc.array(fc.oneof(fc.nat(20), fc.string({ maxLength: 30 })), { maxLength: 6 }),
        (specs, vw, queries, probes) => {
          const docs: Doc[] = specs.map((s, i) => {
            const header: Record<string, string | string[]> = {
              title: `Doc ${i} ${s.words[0]}`,
              owner: "x",
              updated: "2026-01-01",
              class: s.cls,
            };
            if (s.cls === "restricted") header.audience = s.audience;
            const p = parseDoc("p", `d${i}.md`, doc(header, s.words.join(" ")), {
              secrets: [],
              identifiers: [],
              today: "2026-11-13",
            });
            if (!p.ok) throw new Error(p.reason);
            return p.doc;
          });
          const index: PackIndex = {
            pack: "p",
            lines: ["# All", ...docs.map((d, i) => `- [${d.title}](d${i}.md): x`)],
            links: new Map(docs.map((d, i) => [i + 1, d.id])),
          };
          const lib = new Library(docs, [index]);
          const v: Viewer = {
            profile: "group",
            chatId: "c",
            ...(vw.handle ? { handle: vw.handle } : {}),
            outsideMembers: vw.outside,
          };
          const allowed = (d: Doc) =>
            d.class === "group-safe" ||
            (d.class === "restricted" &&
              !vw.outside &&
              vw.handle !== undefined &&
              d.audience.includes(vw.handle));
          const hidden = docs.filter((d) => !allowed(d));
          for (const q of queries) {
            const r = lib.search(q.join(" "), 10, v);
            assert.ok(r.ok);
            for (const d of r.docs) assert.ok(allowed(d), `search gave ${d.id}`);
            for (const h of hidden) assert.ok(!r.text.includes(`${h.id} `), `search text named ${h.id}`);
          }
          for (const p of probes) {
            const id = typeof p === "number" ? `p/d${p}` : p;
            const r = lib.read(id, undefined, undefined, v);
            const d = lib.get(id);
            if (r.ok) assert.ok(d && allowed(d), `read ${id}`);
          }
          const ix = lib.read("index", undefined, undefined, v);
          assert.ok(ix.ok);
          for (const h of hidden) assert.ok(!ix.text.includes(`](${h.path})`), `index linked ${h.id}`);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ── marks and posts (§2.6) ─────────────────────────────────────────────────────────────────────────────

const ACL = aclSchema(LARK_ADAPTERS).parse({
  owner: { id: "lark:owner", tenantId: "lark:t1" },
  chats: [
    { id: "lark:oc_sec", kind: "oncall", mode: "active", answer: "everyone", handle: "sec-gateway-incident" },
    { id: "lark:oc_team", kind: "team", mode: "mention", answer: "everyone", handle: "checkout-team" },
    {
      id: "lark:oc_ext",
      kind: "team",
      mode: "mention",
      answer: "everyone",
      allowExternalMembers: true,
      handle: "ext",
    },
  ],
});

function access() {
  const db = openRegistry(join(tempPacks(), "r.sqlite"));
  const audit = new AuditLog(db);
  const lib = library();
  const marks = new KnowledgeMarks(db, () => NOW);
  const a = new KnowledgeAccess({ library: () => lib, marks, audit, acl: () => ACL });
  return { db, audit, a, marks };
}

describe("privileged-read marks and posts (journey f, §2.6)", () => {
  it("the rule: owner-only marks every group; restricted only outside its audience", () => {
    const o = { docId: "p/x", class: "owner-only" as const, audience: [], via: "read", at: "" };
    const r = { docId: "p/y", class: "restricted" as const, audience: ["sec-a"], via: "read", at: "" };
    assert.equal(postApprovalReason([], "sec-a"), undefined);
    assert.equal(postApprovalReason([o], "sec-a"), "read owner-only knowledge: p/x");
    assert.equal(postApprovalReason([r], "sec-a"), undefined);
    assert.equal(postApprovalReason([r], "team"), "read restricted knowledge for sec-a: p/y");
    assert.equal(postApprovalReason([r], undefined), "read restricted knowledge for sec-a: p/y");
  });

  it("f.2 reading an owner-only doc marks the session, audited; a group-safe read doesn't", () => {
    const { a, db } = access();
    a.read("s1", "owner", "lark:oc_dm", { doc: "acme/runbooks/refund-retries" });
    assert.deepEqual(a.marks.of("s1"), []);
    assert.equal(a.postApproval("s1", "lark:oc_team"), undefined);
    const r = a.read("s1", "owner", "lark:oc_dm", { doc: "acme/incidents/2026-10-refunds" });
    assert.equal(r.isError, false);
    assert.equal(
      a.postApproval("s1", "lark:oc_team"),
      "read owner-only knowledge: acme/incidents/2026-10-refunds",
    );
    assert.equal(
      a.postApproval("s1", "lark:oc_sec"),
      "read owner-only knowledge: acme/incidents/2026-10-refunds",
    );
    assert.equal(
      a.cardLine("s1"),
      "Read owner-only knowledge (acme/incidents/2026-10-refunds): posts to groups need the owner's tap.",
    );
    const rows = db
      .prepare(
        "SELECT kind, decision, refs FROM audit WHERE kind IN ('knowledge.mark', 'tool.call') ORDER BY audit_id",
      )
      .all() as Array<{
      kind: string;
      decision: string;
      refs: string;
    }>;
    assert.deepEqual(
      rows.map((x) => [x.kind, x.decision]),
      [
        ["tool.call", "ok"],
        ["tool.call", "ok"],
        ["knowledge.mark", "marked"],
      ],
    );
    assert.match(rows[0]?.refs ?? "", /"dataClass":"docs"/);
  });

  it("a search hit showing an owner-only doc's lines marks too", () => {
    const { a } = access();
    a.search("s2", "owner", "lark:oc_dm", { query: "root cause" });
    assert.equal(a.marks.of("s2")[0]?.via, "search");
  });

  it("f.4′/4″ restricted: a post inside its audience is free, outside it needs the tap", () => {
    const { a } = access();
    a.read("s3", "owner", "lark:oc_dm", { doc: "acme/security/gateway-auth-bypass" });
    assert.equal(a.postApproval("s3", "lark:oc_sec"), undefined);
    assert.equal(
      a.postApproval("s3", "lark:oc_team"),
      "read restricted knowledge for sec-gateway-incident: acme/security/gateway-auth-bypass",
    );
  });

  it("e group sessions: the chat's handle from the ACL; outside members close restricted docs", () => {
    const { a } = access();
    assert.equal(
      a.read("g1", "group", "lark:oc_sec", { doc: "acme/security/gateway-auth-bypass" }).isError,
      false,
    );
    assert.equal(
      a.read("g2", "group", "lark:oc_team", { doc: "acme/security/gateway-auth-bypass" }).text,
      "No doc acme/security/gateway-auth-bypass.",
    );
    assert.equal(a.offered("coding", "lark:oc_dm"), false);
    assert.equal(a.offered("group", "lark:oc_team"), true);
    const outside = new KnowledgeAccess({
      library: library,
      marks: a.marks,
      audit: new AuditLog(openRegistry(join(tempPacks(), "r.sqlite"))),
      acl: () => ACL,
      outsideMembers: (c) => (c === "lark:oc_sec" ? 1 : 0),
    });
    assert.equal(
      outside.read("g3", "group", "lark:oc_sec", { doc: "acme/security/gateway-auth-bypass" }).isError,
      true,
    );
  });

  it("f.7–8 marks are in the registry (a restart keeps them) and a new session of the episode inherits them", () => {
    const { db, a } = access();
    db.prepare(
      "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES ('e1', 'lark:oc_dm', ?, ?)",
    ).run(NOW.toISOString(), NOW.toISOString());
    const ins = db.prepare(
      "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, 'lark:oc_dm', 'e1', 'owner', ?, ?)",
    );
    ins.run("s1", NOW.toISOString(), NOW.toISOString());
    a.read("s1", "owner", "lark:oc_dm", { doc: "acme/incidents/2026-10-refunds" });
    const again = new KnowledgeMarks(db);
    assert.equal(again.of("s1").length, 1);
    ins.run("s2", NOW.toISOString(), NOW.toISOString());
    a.inheritEpisode("s2", "e1");
    assert.equal(a.marks.of("s2")[0]?.via, "inherited");
    assert.ok(a.postApproval("s2", "lark:oc_team"));
  });

  it("Q7 marks travel with what a marked session wrote; its reader is marked; a group may not see it", () => {
    const { a } = access();
    a.read("s1", "owner", "lark:oc_dm", { doc: "acme/security/gateway-auth-bypass" });
    a.carry("s1", "person:lark:alice");
    a.carry("s9", "person:lark:bob");
    assert.equal(a.carriedVisible("person:lark:alice", "group", "lark:oc_team"), false);
    assert.equal(a.carriedVisible("person:lark:alice", "group", "lark:oc_sec"), true);
    assert.equal(a.carriedVisible("person:lark:bob", "group", "lark:oc_team"), true, "nothing carried");
    a.readCarried("s5", "person:lark:alice");
    assert.equal(a.marks.of("s5")[0]?.via, "carried:person:lark:alice");
    assert.ok(a.postApproval("s5", "lark:oc_team"));
  });
});
