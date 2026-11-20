// T18 people notes: the owner's `/fushi person …` and `/fushi people`, the audited write log with undo,
// and who sees what: owner sessions everything, group sessions name/role/team of their own members only
// (never notes), coding sessions nothing; a session writes only on the owner's own instruction.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { PeopleAccess, PeopleNotes } from "../src/core/people/index.ts";
import { type Db, insertEpisode, insertSession, openRegistry } from "../src/core/registry/index.ts";
import type { OwnerTurn } from "../src/core/sessions/memory.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { buildFushiServer } from "../src/core/sessions/tools.ts";

const HOME = "home";
const NOW = new Date("2026-11-12T10:00:00.000Z");

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fushi-people-"));
  const db: Db = openRegistry(join(dir, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db, { now: () => NOW });
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => NOW });
  adapter.addGroup("team", { name: "Checkout team", members: { owner: HOME, alice: HOME, alex1: HOME } });
  adapter.addGroup("oncall", { name: "Payments oncall", members: { owner: HOME, bob: HOME, alex2: HOME } });
  for (const [id, name] of [
    ["alice", "Alice Wong"],
    ["bob", "Bob Li"],
    ["alex1", "Alex"],
    ["alex2", "Alex"],
  ] as const)
    adapter.memberNames.set(id, name);
  insertEpisode(db, { episodeId: "E1", chatId: f("dm"), at: NOW });
  insertSession(db, {
    sessionId: "S1",
    chatId: f("dm"),
    episodeId: "E1",
    profile: "owner",
    model: "m",
    cwd: "/",
    dial: "relaxed",
    at: NOW,
  });
  const file = join(dir, "people.yaml");
  const notes = new PeopleNotes({ file, db, audit, now: () => NOW });
  const access = new PeopleAccess({
    notes,
    adapter: () => adapter,
    groups: () => [f("team"), f("oncall")],
  });
  const turn = (o: Partial<OwnerTurn> = {}): OwnerTurn => ({
    sessionId: "S1",
    chatId: f("dm"),
    outside: false,
    ownerInDm: true,
    text: "Alice is QA, she owns the regression suite",
    ...o,
  });
  return { dir, db, file, notes, access, adapter, turn };
}

describe("people notes: the store", () => {
  it("writes people.yaml (0600) by person ID, audits each write with a diff, and undoes the last change", () => {
    const s = setup();
    const r = s.notes.set(f("alice"), "role", "QA lead", { actor: f("owner") });
    assert.equal(r.ok && r.changed, true);
    s.notes.set(f("alice"), "name", "Alice Wong", { actor: f("owner") });
    assert.equal(statSync(s.file).mode & 0o777, 0o600);
    assert.match(readFileSync(s.file, "utf8"), /fake:alice/);
    assert.deepEqual(s.notes.get(f("alice")), { role: "QA lead", name: "Alice Wong" });
    const rows = s.db
      .prepare("SELECT person_id, diff, actor FROM people_writes ORDER BY write_id")
      .all() as Array<{
      person_id: string;
      diff: string;
      actor: string;
    }>;
    assert.equal(rows.length, 2);
    assert.match(rows[0]?.diff ?? "", /\+role: QA lead/);
    const audits = s.db
      .prepare("SELECT decision FROM audit WHERE kind = 'people.write' ORDER BY audit_id")
      .all() as Array<{ decision: string }>;
    assert.deepEqual(
      audits.map((a) => a.decision),
      ["created", "updated"],
    );
    // An unchanged value writes nothing.
    assert.deepEqual(
      (s.notes.set(f("alice"), "role", "QA lead", { actor: f("owner") }) as { changed: boolean }).changed,
      false,
    );
    const u = s.notes.undo(f("owner"));
    assert.equal(u.ok, true);
    assert.deepEqual(s.notes.get(f("alice")), { role: "QA lead" });
    assert.equal(s.notes.undo(f("owner")).ok, true);
    assert.equal(s.notes.get(f("alice")), undefined);
    assert.deepEqual(s.notes.undo(f("owner")), { ok: false, reason: "nothing to undo" });
    // The log is append-only.
    assert.throws(() => s.db.prepare("DELETE FROM people_writes").run(), /append-only/);
  });

  it("refuses an over-long field and a non-ID key", () => {
    const s = setup();
    assert.equal(s.notes.set(f("alice"), "role", "x".repeat(201), { actor: "o" }).ok, false);
    assert.equal(s.notes.set("alice", "role", "QA", { actor: "o" }).ok, false);
  });
});

describe("people notes: who sees what", () => {
  it("owner sessions read everything; group sessions name, role and team of their own members, never notes", async () => {
    const s = setup();
    s.notes.set(f("alice"), "name", "Alice Wong", { actor: "o" });
    s.notes.set(f("alice"), "role", "QA", { actor: "o" });
    s.notes.set(f("alice"), "notes", "on leave next week; prefers DMs", { actor: "o" });
    s.notes.set(f("bob"), "name", "Bob Li", { actor: "o" });
    s.notes.set(f("bob"), "team", "payments", { actor: "o" });
    assert.match(s.access.ownerInfo("alice"), /notes: on leave next week/);
    assert.match(s.access.ownerInfo(undefined), /Bob Li[\s\S]*team: payments/);
    const inTeam = await s.access.whoIs("Alice Wong", f("team"));
    assert.equal(inTeam, "Alice Wong · role: QA");
    assert.ok(!inTeam.includes("leave"));
    // Bob isn't in the team group: not shown there, whatever the notes hold.
    assert.equal(await s.access.whoIs("Bob Li", f("team")), 'no member of this group is named "Bob Li"');
    assert.equal(await s.access.whoIs("Bob Li", f("oncall")), "Bob Li · team: payments");
    // A member with no notes: the name only.
    assert.equal(await s.access.whoIs("Alex", f("team")), "Alex · no role or team noted");
  });

  it("T14 Q7: a note a marked session wrote stays out of a group that may not see it; the owner's read is reported", async () => {
    const s = setup();
    s.notes.set(f("alice"), "name", "Alice Wong", { actor: "o" });
    s.notes.set(f("alice"), "role", "QA", { actor: "o" });
    const hidden = await s.access.whoIs("Alice Wong", f("team"), (id) => id === f("alice"));
    assert.equal(hidden, "Alice Wong · no role or team noted");
    const seen: string[][] = [];
    s.access.ownerInfo("alice", (ids) => seen.push(ids));
    assert.deepEqual(seen, [[f("alice")]]);
  });

  it("the profiles: person_info for owner sessions, who_is for group sessions, nothing for coding", async () => {
    assert.ok(FUSHI_TOOLS.owner.includes("person_info"));
    assert.ok(!FUSHI_TOOLS.owner.includes("who_is"));
    assert.ok(FUSHI_TOOLS.group.includes("who_is"));
    assert.ok(!FUSHI_TOOLS.group.includes("person_info"));
    assert.ok(!FUSHI_TOOLS.coding.some((t) => t === "who_is" || t === "person_info"));
    const base = {
      reply: async () => ({ ok: true as const, note: "" }),
      sessionNote: () => ({ ok: true as const }),
      misrouted: () => "",
      manifest: [],
      runManifest: async () => {
        throw new Error("no");
      },
      personInfo: () => "everything",
      whoIs: async () => "name only",
    };
    const tools = (profile: "owner" | "group" | "coding") =>
      buildFushiServer({ ...base, profile }).tools.map((t) => t.name);
    assert.ok(tools("owner").includes("person_info") && !tools("owner").includes("who_is"));
    assert.ok(tools("group").includes("who_is") && !tools("group").includes("person_info"));
    assert.ok(!tools("coding").includes("who_is") && !tools("coding").includes("person_info"));
  });
});

describe("people notes: remember with a person target", () => {
  it("writes on the owner's own instruction in the DM; refuses otherwise; asks when the name is ambiguous", async () => {
    const s = setup();
    const ok = await s.access.rememberPerson(
      { person: "Alice Wong", role: "QA", text: "owns the regression suite" },
      s.turn(),
    );
    assert.deepEqual(ok, {
      ok: true,
      personId: f("alice"),
      text: "noted on Alice Wong (people notes): role: QA; notes: owns the regression suite",
    });
    assert.deepEqual(s.notes.get(f("alice")), {
      name: "Alice Wong",
      role: "QA",
      notes: "owns the regression suite",
    });
    const row = s.db
      .prepare("SELECT actor, session_id FROM people_writes ORDER BY write_id DESC LIMIT 1")
      .get() as {
      actor: string;
      session_id: string | null;
    };
    assert.deepEqual([row.actor, row.session_id], ["S1", "S1"]);
    // Not the owner's own message in the DM (a group turn, an alert): refused, nothing written.
    const notOwner = await s.access.rememberPerson(
      { person: "Bob Li", role: "SRE" },
      s.turn({ ownerInDm: false }),
    );
    assert.equal(notOwner.ok, false);
    assert.equal(s.notes.get(f("bob")), undefined);
    // A session that read outside content: only when the owner's message names the person.
    const outside = await s.access.rememberPerson(
      { person: "Bob Li", role: "SRE" },
      s.turn({ outside: true, text: "remember that" }),
    );
    assert.equal(outside.ok, false);
    const named = await s.access.rememberPerson(
      { person: "Bob Li", role: "SRE" },
      s.turn({ outside: true, text: "Bob Li is our SRE" }),
    );
    assert.equal(named.ok, true);
    const amb = await s.access.rememberPerson(
      { person: "Alex", team: "x" },
      s.turn({ text: "Alex is on team x" }),
    );
    assert.equal(amb.ok, false);
    assert.deepEqual(amb.ok ? [] : amb.candidates, ["Alex", "Alex"]);
    const unknown = await s.access.rememberPerson({ person: "Nobody", role: "x" }, s.turn());
    assert.match(unknown.ok ? "" : unknown.reason, /^no one named "Nobody"/);
  });

  it("the remember tool takes `person` and sends it to the people notes, not persona memory", async () => {
    const calls: unknown[] = [];
    const server = buildFushiServer({
      profile: "owner",
      reply: async () => ({ ok: true as const, note: "" }),
      sessionNote: () => ({ ok: true as const }),
      misrouted: () => "",
      manifest: [],
      runManifest: async () => {
        throw new Error("no");
      },
      remember: () => {
        throw new Error("persona memory must not be written");
      },
      rememberPerson: async (a) => {
        calls.push(a);
        return { ok: true, text: "noted" };
      },
    });
    const t = server.tools.find((x) => x.name === "remember");
    const r = await t?.handler({ person: "Alice", role: "QA" }, {});
    const first = r?.content[0];
    assert.equal(first?.type === "text" ? first.text : undefined, "noted");
    assert.deepEqual(calls, [{ person: "Alice", role: "QA" }]);
  });
});
