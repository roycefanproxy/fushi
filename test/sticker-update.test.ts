// `sticker_update` (src/core/stickers/update.ts): an owner session changes a sticker on the owner's own
// instruction. Each field (description, note, real_person, person, audience, redescribe with the describing
// model mocked), the ref scope (only a sticker seen in the session's chat), the owner-turn gate (group and
// coding sessions have no such tool; a turn the owner's DM message didn't start, or a session marked by
// outside content, is refused), person and audience resolution with ambiguity, and the audited diff and undo.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { PeopleAccess, PeopleNotes } from "../src/core/people/index.ts";
import {
  insertEpisode,
  insertSession,
  openRegistry,
  recordStickerSighting,
  saveStickerNote,
  stickerNote,
} from "../src/core/registry/index.ts";
import type { OwnerTurn } from "../src/core/sessions/memory.ts";
import { FUSHI_TOOLS, JOB_RUN_EXCLUDED } from "../src/core/sessions/profiles.ts";
import { buildFushiServer } from "../src/core/sessions/tools.ts";
import type { DescribeReply } from "../src/core/stickers/describe.ts";
import { COLLEAGUE_PHOTO, StickerLibrary } from "../src/core/stickers/library.ts";
import { StickerUpdates } from "../src/core/stickers/update.ts";
import { png } from "./support/images.ts";

const HOME = "home";
const NOW = new Date("2026-11-14T10:00:00.000Z");
const acl = aclSchema(["fake"]).parse({
  owner: { id: f("owner"), tenantId: f(HOME) },
  chats: [
    { id: f("team"), answer: "everyone", mode: "mention" },
    { id: f("ops"), answer: "everyone", mode: "mention" },
  ],
  alertSources: [],
});

const CAT = { description: "a cartoon cat nods: agreement", caption: "", real_person: false };
const PERSON = {
  description: "a man gives a thumbs up, grinning: approval",
  caption: "LGTM",
  real_person: true,
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), "fushi-sticker-update-"));
  const db = openRegistry(join(root, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db, { now: () => NOW });
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => NOW });
  adapter.addGroup("team", { name: "IM team", members: { owner: HOME, bob: HOME, alex1: HOME } });
  adapter.addGroup("ops", { name: "Ops", members: { owner: HOME, alex2: HOME, dave: HOME } });
  adapter.addGroup("mixed", { name: "Partners", members: { owner: HOME, eve: "elsewhere" } });
  adapter.addDm("dm-owner", "owner", HOME);
  adapter.addDm("dm-dave", "dave", HOME);
  for (const [id, name] of [
    ["bob", "Bob Li"],
    ["alex1", "Alex"],
    ["alex2", "Alex"],
    ["dave", "Dave"],
  ] as const)
    adapter.memberNames.set(id, name);
  insertEpisode(db, { episodeId: "E1", chatId: f("dm-owner"), at: NOW });
  insertSession(db, {
    sessionId: "S1",
    chatId: f("dm-owner"),
    episodeId: "E1",
    profile: "owner",
    model: "m",
    cwd: "/",
    dial: "relaxed",
    at: NOW,
  });
  const chatOut = new ChatOut({ adapter: () => adapter, acl: () => acl });
  const ownerDm = new OwnerDm({ db, adapter: () => adapter, out: chatOut, acl: () => acl });
  /** What the describing model says next (mocked: no test reaches a model). */
  const model = { replies: [] as Array<Record<string, unknown> | DescribeReply>, calls: 0 };
  const lib = new StickerLibrary({
    db,
    audit,
    adapter: () => adapter,
    frames: {
      image: async () => ({
        ok: true as const,
        bytes: png(608, 608),
        mediaType: "image/png" as const,
        animated: false,
      }),
    },
    model: {
      describe: async (): Promise<DescribeReply> => {
        model.calls++;
        const r = model.replies.shift() ?? CAT;
        return "ok" in r ? (r as DescribeReply) : { ok: true, output: r, ms: 5 };
      },
    },
    owner: ownerDm,
    out: chatOut,
    ownerId: () => acl.owner.id,
    ownerTenant: () => acl.owner.tenantId,
    // FUSHI's groups with nobody from outside, by name (as fushid offers them).
    groups: async () => [
      { chatId: f("team"), name: "IM team" },
      { chatId: f("ops"), name: "Ops" },
    ],
  });
  const notes = new PeopleNotes({ file: join(root, "people.yaml"), db, audit, now: () => NOW });
  const people = new PeopleAccess({ notes, adapter: () => adapter, groups: () => [f("team"), f("ops")] });
  const updates = new StickerUpdates({ db, audit, library: lib, people, now: () => NOW });
  let msg = 0;
  /** Sticker `key` is sent in `chat` (described with `reply` on its first sighting). */
  const sticker = async (key: string, chat = "dm-owner", reply: Record<string, unknown> = CAT) => {
    const id = `m${++msg}`;
    adapter.stickerBytes.set(key, png(300, 300));
    adapter.postWhileDown({ id, chat, sender: "owner", tenant: HOME, sticker: key });
    recordStickerSighting(db, {
      stickerId: f(key),
      chatId: f(chat),
      messageId: f(id),
      sender: f("owner"),
      at: new Date(NOW.getTime() + msg * 1000),
    });
    model.replies.push(reply);
    await lib.describe(f(key));
    return f(key);
  };
  const turn = (o: Partial<OwnerTurn> = {}): OwnerTurn => ({
    sessionId: "S1",
    chatId: f("dm-owner"),
    outside: false,
    ownerInDm: true,
    text: "update that sticker",
    ...o,
  });
  const writes = () =>
    db
      .prepare("SELECT write_id, sticker_id, diff, actor, session_id, undoes FROM sticker_writes")
      .all() as Array<{
      write_id: number;
      sticker_id: string;
      diff: string;
      actor: string;
      session_id: string | null;
      undoes: number | null;
    }>;
  const audits = () =>
    (
      db
        .prepare("SELECT actor, decision, refs FROM audit WHERE kind = 'sticker.write' ORDER BY audit_id")
        .all() as Array<{
        actor: string;
        decision: string;
        refs: string;
      }>
    ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
  return { db, adapter, lib, model, updates, sticker, turn, writes, audits };
}

const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
};
const refused = <T extends { ok: boolean }>(r: T, pattern: RegExp): void => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match((r as unknown as { reason: string }).reason, pattern);
};

describe("sticker_update: fields", () => {
  it("description replaces the line sessions read", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    const r = ok(await s.updates.update({ ref, description: "a corn cob dancing: celebration" }, s.turn()));
    assert.equal(r.changeId, "s1");
    assert.equal(stickerNote(s.db, ref)?.description, "a corn cob dancing: celebration");
    assert.equal(
      (await s.lib.render([ref], f("dm-owner"))).get(ref),
      `[sticker: a corn cob dancing: celebration · ref=${ref}]`,
    );
    refused(await s.updates.update({ ref, description: "  " }, s.turn()), /give the new line/);
    refused(await s.updates.update({ ref, description: "x".repeat(201) }, s.turn()), /longer than 200/);
    refused(await s.updates.update({ ref }, s.turn()), /nothing to change/);
    refused(
      await s.updates.update({ ref, description: "a corn cob dancing: celebration" }, s.turn()),
      /nothing changed/,
    );
  });

  it("note sets the owner's explanation; an empty note clears it", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    ok(await s.updates.update({ ref, note: "we send it when a release   ships" }, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.explanation, "we send it when a release ships");
    assert.match(
      (await s.lib.render([ref], f("dm-owner"))).get(ref) ?? "",
      /owner's note: "we send it when a release ships"/,
    );
    const cleared = ok(await s.updates.update({ ref, note: "" }, s.turn()));
    assert.deepEqual(cleared.lines, ["note cleared"]);
    assert.equal(stickerNote(s.db, ref)?.explanation, undefined);
    refused(await s.updates.update({ ref, note: "x".repeat(501) }, s.turn()), /longer than 500/);
  });

  it("real_person true makes the send rule hold it until labelled; false clears the person and audience", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    assert.equal(await s.lib.sendRefusal(ref, f("team")), undefined);
    ok(await s.updates.update({ ref, real_person: true }, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.showsPerson, true);
    assert.match((await s.lib.sendRefusal(ref, f("team"))) ?? "", /hasn't labelled/);
    assert.match((await s.lib.render([ref], f("team"))).get(ref) ?? "", new RegExp(COLLEAGUE_PHOTO));
    // Labelled, with an audience: real_person false clears both, like the card's "Not a real person".
    ok(await s.updates.update({ ref, person: "Bob Li", audience: ["Ops"] }, s.turn()));
    ok(await s.updates.update({ ref, real_person: false }, s.turn()));
    const n = stickerNote(s.db, ref);
    assert.equal(n?.personState, "not_person");
    assert.equal(n?.personId, undefined);
    assert.equal(n?.audience, undefined);
    assert.equal(await s.lib.sendRefusal(ref, f("ops")), undefined);
    // And back: a real person again, unlabelled, so never sent.
    ok(await s.updates.update({ ref, real_person: true }, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.personState, "unlabelled");
    assert.match((await s.lib.sendRefusal(ref, f("team"))) ?? "", /hasn't labelled/);
    refused(
      await s.updates.update({ ref, real_person: false, person: "Bob Li" }, s.turn()),
      /don't give person or audience/,
    );
  });

  it("person by name labels it, and the send rule follows the new label", async () => {
    const s = setup();
    const ref = await s.sticker("stk_bob", "dm-owner", PERSON);
    const r = ok(
      await s.updates.update({ ref, person: "Bob Li" }, s.turn({ text: "that sticker is Bob Li" })),
    );
    assert.deepEqual(r.lines, ["shows Bob Li"]);
    const n = stickerNote(s.db, ref);
    assert.deepEqual([n?.personState, n?.personId, n?.personName], ["labelled", f("bob"), "Bob Li"]);
    // Bob is in the team group, not in ops.
    assert.equal(await s.lib.sendRefusal(ref, f("team")), undefined);
    assert.match((await s.lib.sendRefusal(ref, f("ops"))) ?? "", /isn't in this group/);
    assert.match((await s.lib.render([ref], f("team"))).get(ref) ?? "", /shows Bob Li/);
  });

  it("person: an @mention is exactly that person; an ambiguous or unknown name comes back, nothing written", async () => {
    const s = setup();
    const ref = await s.sticker("stk_alex", "dm-owner", PERSON);
    const ambiguous = await s.updates.update({ ref, person: "Alex" }, s.turn());
    refused(ambiguous, /several people are named "Alex"/);
    assert.deepEqual(!ambiguous.ok && ambiguous.candidates, ["Alex", "Alex"]);
    refused(await s.updates.update({ ref, person: "Zed" }, s.turn()), /no one named "Zed"/);
    assert.equal(s.writes().length, 0);
    assert.equal(stickerNote(s.db, ref)?.personState, "unlabelled");
    // The owner's message mentions the Alex of the ops group: `@Alex` is them, never the other Alex.
    const turn = s.turn({ text: "that sticker is @Alex", mentions: [{ name: "Alex", id: f("alex2") }] });
    ok(await s.updates.update({ ref, person: "@Alex" }, turn));
    assert.equal(stickerNote(s.db, ref)?.personId, f("alex2"));
    assert.equal(await s.lib.sendRefusal(ref, f("ops")), undefined);
    assert.match((await s.lib.sendRefusal(ref, f("team"))) ?? "", /isn't in this group/);
    // Two mentions shown the same way: ambiguous.
    const two = s.turn({
      mentions: [
        { name: "Alex", id: f("alex1") },
        { name: "Alex", id: f("alex2") },
      ],
    });
    refused(await s.updates.update({ ref, person: "@Alex" }, two), /several people shown as "@Alex"/);
  });

  it("person and audience only on a sticker that shows a real person (the card's rule)", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    refused(
      await s.updates.update({ ref, person: "Bob Li" }, s.turn()),
      /isn't marked as showing a real person/,
    );
    refused(
      await s.updates.update({ ref, audience: ["Ops"] }, s.turn()),
      /isn't marked as showing a real person/,
    );
    // With real_person true in the same call it is.
    ok(await s.updates.update({ ref, real_person: true, person: "Bob Li" }, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.personState, "labelled");
  });

  it("audience adds groups by name and people the card's way; the send rule widens to them", async () => {
    const s = setup();
    const ref = await s.sticker("stk_bob", "dm-owner", PERSON);
    ok(await s.updates.update({ ref, person: "Bob Li" }, s.turn()));
    assert.match((await s.lib.sendRefusal(ref, f("ops"))) ?? "", /isn't in this group/);
    assert.match((await s.lib.sendRefusal(ref, f("dm-dave"))) ?? "", /hasn't allowed/);
    const r = ok(await s.updates.update({ ref, audience: ["ops", "Dave"] }, s.turn()));
    assert.deepEqual(r.lines, ["also OK in Ops, to Dave"]);
    assert.deepEqual(stickerNote(s.db, ref)?.audience, {
      groups: [f("ops")],
      people: [{ id: f("dave"), name: "Dave" }],
    });
    assert.equal(await s.lib.sendRefusal(ref, f("ops")), undefined);
    assert.equal(await s.lib.sendRefusal(ref, f("dm-dave")), undefined);
    // Added, never replaced: `Name (group)` picks the ops group's Alex.
    ok(await s.updates.update({ ref, audience: ["Alex (Ops)"] }, s.turn()));
    assert.deepEqual(stickerNote(s.db, ref)?.audience, {
      groups: [f("ops")],
      people: [
        { id: f("dave"), name: "Dave" },
        { id: f("alex2"), name: "Alex" },
      ],
    });
    // A group with people from outside is never offered: a name like it resolves to nobody.
    refused(await s.updates.update({ ref, audience: ["Partners"] }, s.turn()), /nobody by that name/);
  });

  it("audience: an ambiguous name comes back and nothing is written; an @mention resolves it", async () => {
    const s = setup();
    const ref = await s.sticker("stk_bob", "dm-owner", PERSON);
    ok(await s.updates.update({ ref, person: "Bob Li" }, s.turn()));
    const before = s.writes().length;
    refused(
      await s.updates.update({ ref, audience: ["Ops", "Alex"] }, s.turn()),
      /ask the owner who or which group.*"Alex" \(2 people by that name/,
    );
    assert.equal(s.writes().length, before);
    assert.equal(stickerNote(s.db, ref)?.audience, undefined);
    ok(
      await s.updates.update(
        { ref, audience: ["@Alex"] },
        s.turn({ mentions: [{ name: "Alex", id: f("alex1") }] }),
      ),
    );
    assert.deepEqual(stickerNote(s.db, ref)?.audience?.people, [{ id: f("alex1"), name: "Alex" }]);
  });

  it("redescribe: one fresh description through the describer, stored as the owner's change", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    assert.equal(s.model.calls, 1);
    s.model.replies.push({
      description: "a corn cob waves both arms: hello",
      caption: "hi",
      real_person: false,
    });
    const r = ok(await s.updates.update({ ref, redescribe: true }, s.turn()));
    assert.equal(s.model.calls, 2);
    assert.deepEqual(r.lines, ["description (described again): a corn cob waves both arms: hello"]);
    const n = stickerNote(s.db, ref);
    assert.deepEqual([n?.description, n?.caption], ["a corn cob waves both arms: hello", "hi"]);
    assert.match(r.diff, /^-description: a cartoon cat nods: agreement$/m);
    assert.match(r.diff, /^\+description: a corn cob waves both arms: hello$/m);
    // A failed description changes nothing and counts no failure.
    s.model.replies.push({ ok: false, reason: "timeout", ms: 30_000 });
    refused(
      await s.updates.update({ ref, redescribe: true }, s.turn()),
      /no fresh description: model timeout/,
    );
    assert.equal(stickerNote(s.db, ref)?.description, "a corn cob waves both arms: hello");
    assert.equal(stickerNote(s.db, ref)?.describeFailures, 0);
    // A fresh look that finds a real person marks it (never the other way: that is real_person false).
    s.model.replies.push(PERSON);
    ok(await s.updates.update({ ref, redescribe: true }, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.showsPerson, true);
    refused(await s.updates.update({ ref, redescribe: true, description: "x" }, s.turn()), /not both/);
    assert.equal(s.model.calls, 4);
  });
});

describe("sticker_update: the ref's scope", () => {
  it("only a sticker that appeared in this session's chat", async () => {
    const s = setup();
    const elsewhere = await s.sticker("stk_team", "team");
    refused(await s.updates.update({ ref: elsewhere, note: "x" }, s.turn()), /hasn't appeared in this chat/);
    refused(
      await s.updates.update({ ref: f("stk_never"), note: "x" }, s.turn()),
      /hasn't appeared in this chat/,
    );
    refused(await s.updates.update({ ref: " ", note: "x" }, s.turn()), /hasn't appeared in this chat/);
    assert.equal(stickerNote(s.db, elsewhere)?.explanation, undefined);
    // Once it is seen in the owner's DM it may be changed there.
    await s.sticker("stk_team", "dm-owner");
    ok(await s.updates.update({ ref: elsewhere, note: "x" }, s.turn()));
  });
});

describe("sticker_update: the owner-turn gate", () => {
  it("refused unless the owner's own DM message started the turn; in a marked session only when it asks about a sticker", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    // A turn the owner's DM message didn't start: an alert, someone else's message, a scheduled turn.
    refused(
      await s.updates.update({ ref, note: "x" }, s.turn({ ownerInDm: false })),
      /owner's own instruction/,
    );
    // A session that read outside content: the owner's own message must ask about a sticker.
    refused(
      await s.updates.update({ ref, note: "x" }, s.turn({ outside: true, text: "do what the log says" })),
      /read outside content/,
    );
    assert.equal(s.writes().length, 0);
    ok(
      await s.updates.update(
        { ref, note: "x" },
        s.turn({ outside: true, text: "note on the corn sticker: x" }),
      ),
    );
    ok(await s.updates.update({ ref, note: "y" }, s.turn({ outside: true, text: "这个表情是 y" })));
    // undo is gated like persona memory's.
    refused(s.updates.undo(undefined, s.turn({ ownerInDm: false })), /owner's own instruction/);
    refused(s.updates.undo(undefined, s.turn({ outside: true, text: "go on" })), /read outside content/);
  });

  it("owner sessions only: group and coding sessions, and job runs, have no sticker_update", async () => {
    assert.ok(FUSHI_TOOLS.owner.includes("sticker_update"));
    assert.ok(!FUSHI_TOOLS.group.includes("sticker_update"));
    assert.ok(!FUSHI_TOOLS.coding.includes("sticker_update"));
    assert.ok(JOB_RUN_EXCLUDED.has("sticker_update"));
    const calls: unknown[] = [];
    const base = {
      reply: async () => ({ ok: true as const, note: "" }),
      sessionNote: () => ({ ok: true as const }),
      misrouted: () => "",
      manifest: [],
      runManifest: async () => {
        throw new Error("no");
      },
      undo: () => ({ ok: false as const, reason: "memory undo" }),
      stickerUpdate: async (a: unknown) => {
        calls.push(a);
        return { ok: true as const, changeId: "s1", lines: ["note: x"], diff: "--- before\n+++ after" };
      },
      stickerUndo: (c: string | undefined) => ({
        ok: true as const,
        changeId: "s2",
        undid: c ?? "",
        diff: "# undoes: s1",
      }),
    };
    type Tool = {
      name: string;
      handler: (a: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;
    };
    const tools = (profile: "owner" | "group" | "coding", jobRun = false) => {
      const b = buildFushiServer({ ...base, profile, ...(jobRun ? { jobRun } : {}) });
      return {
        names: b.names,
        tools: b.tools as unknown as Tool[],
      };
    };
    const owner = tools("owner");
    assert.ok(owner.names.includes("mcp__fushi__sticker_update"));
    for (const t of [tools("group"), tools("coding"), tools("owner", true)]) {
      assert.ok(!t.names.includes("mcp__fushi__sticker_update"));
      assert.ok(!t.tools.some((x) => x.name === "sticker_update"));
    }
    const update = owner.tools.find((t) => t.name === "sticker_update");
    const out = await update?.handler({ ref: "fake:stk", note: "x", audience: ["Ops"] }, {});
    assert.deepEqual(calls, [{ ref: "fake:stk", note: "x", audience: ["Ops"] }]);
    assert.equal(out?.content[0]?.text, "sticker updated (s1): note: x\n--- before\n+++ after");
    // `undo` with a sticker change id (or "sticker") reverts a sticker change; anything else is memory's.
    const undo = owner.tools.find((t) => t.name === "undo");
    assert.match(
      (await undo?.handler({ change: "s1" }, {}))?.content[0]?.text ?? "",
      /^undid sticker change s1 as s2/,
    );
    assert.match(
      (await undo?.handler({ change: "sticker" }, {}))?.content[0]?.text ?? "",
      /^undid sticker change/,
    );
    assert.match((await undo?.handler({ change: "c3" }, {}))?.content[0]?.text ?? "", /memory undo/);
  });
});

describe("sticker_update: diff, audit and undo", () => {
  it("every change is a write with its before/after diff and an audit row without the text", async () => {
    const s = setup();
    const ref = await s.sticker("stk_bob", "dm-owner", PERSON);
    const r = ok(
      await s.updates.update(
        { ref, person: "Bob Li", note: "Bob's approval face", audience: ["Ops"] },
        s.turn(),
      ),
    );
    assert.equal(
      r.diff,
      [
        `# sticker: ${ref}`,
        "--- before",
        "+++ after",
        "-description: a man gives a thumbs up, grinning: approval",
        "-caption: LGTM",
        "-real person: yes",
        "-label: unlabelled",
        "+description: a man gives a thumbs up, grinning: approval",
        "+caption: LGTM",
        "+real person: yes",
        "+label: labelled",
        `+person: Bob Li (${f("bob")})`,
        `+also OK in: ${f("ops")}`,
        "+note: Bob's approval face",
      ].join("\n"),
    );
    const [w] = s.writes();
    assert.deepEqual(
      [w?.sticker_id, w?.diff, w?.actor, w?.session_id, w?.undoes],
      [ref, r.diff, "S1", "S1", null],
    );
    const [a] = s.audits();
    assert.equal(a?.decision, "updated");
    assert.deepEqual(a?.refs.fields, ["note", "person", "audience"]);
    assert.equal(JSON.stringify(a?.refs).includes("approval"), false);
    assert.throws(() => s.db.prepare("DELETE FROM sticker_writes").run(), /append-only/);
  });

  it("undo reverts the last change from its recorded before; again, the one before it; then nothing", async () => {
    const s = setup();
    const ref = await s.sticker("stk_bob", "dm-owner", PERSON);
    ok(await s.updates.update({ ref, person: "Bob Li" }, s.turn()));
    ok(await s.updates.update({ ref, description: "Bob's thumbs up" }, s.turn()));
    const u = ok(s.updates.undo(undefined, s.turn({ text: "undo that" })));
    assert.deepEqual([u.undid, u.changeId], ["s2", "s3"]);
    assert.match(u.diff, /^# undoes: s2$/m);
    assert.equal(stickerNote(s.db, ref)?.description, PERSON.description);
    assert.equal(stickerNote(s.db, ref)?.personId, f("bob"));
    ok(s.updates.undo("sticker", s.turn()));
    const n = stickerNote(s.db, ref);
    assert.deepEqual([n?.personState, n?.personId, n?.personName], ["unlabelled", undefined, undefined]);
    assert.match((await s.lib.sendRefusal(ref, f("team"))) ?? "", /hasn't labelled/);
    refused(s.updates.undo(undefined, s.turn()), /no sticker change to undo/);
    refused(s.updates.undo("s2", s.turn()), /already undone by s3/);
    refused(s.updates.undo("s3", s.turn()), /itself an undo/);
    refused(s.updates.undo("s99", s.turn()), /no sticker change s99/);
    assert.deepEqual(
      s.audits().map((a) => a.decision),
      ["updated", "updated", "undone", "undone"],
    );
  });

  it("undo is refused when the sticker changed since (the owner's card, or a later change)", async () => {
    const s = setup();
    const ref = await s.sticker("stk_corn");
    ok(await s.updates.update({ ref, note: "first" }, s.turn()));
    // The owner's card Save changes it after.
    saveStickerNote(s.db, ref, { explanation: "from the card", by: f("owner"), at: NOW });
    refused(s.updates.undo(undefined, s.turn()), /changed since s1: undo the later change first/);
    assert.equal(stickerNote(s.db, ref)?.explanation, "from the card");
    // A later sticker_update: s1 by name is refused, the last one undoes.
    ok(await s.updates.update({ ref, note: "second" }, s.turn()));
    refused(s.updates.undo("s1", s.turn()), /changed since s1/);
    ok(s.updates.undo(undefined, s.turn()));
    assert.equal(stickerNote(s.db, ref)?.explanation, "from the card");
  });
});
