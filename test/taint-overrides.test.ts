// The owner's taint per pack tool in running sessions (safeguards §4, owner decision 2026-11-21): the guard's
// mark reads each session's resolved override (`sessions.taint`, keyed `<pack>/<tool>`). `mark` marks every
// profile; `clean` keeps only an owner session clean, still sets its private read and writes a
// `taint.override` audit row. The follow-up and intake paths are in test/scheduler.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { manifestHash } from "../src/core/manifests/hash.ts";
import { parseToolsYaml } from "../src/core/manifests/schema.ts";
import { getSession } from "../src/core/registry/index.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import {
  codingStarted,
  dm,
  GROUP,
  grp,
  type Harness,
  harness,
  OWNER,
  started,
} from "./support/sessions-world.ts";

const TOOLS = `tools:
  - name: acme_metrics
    description: A service's error rate.
    args:
      service: { type: string, maxLen: 60 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: aggregate
    profiles: [owner, group, coding]
  - name: user_records
    description: A user's records.
    args:
      id: { type: string, maxLen: 20 }
    command: [echo, "{id}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner, group]
`;
const SPECS = parseToolsYaml(TOOLS).tools;
const hashOf = (name: string) => manifestHash(SPECS.find((t) => t.name === name) as never);

/** Every tool comes from pack `acme`, as fushid's `packOf` says. */
const packOf = () => "acme";

function world(tools: Record<string, unknown>, o: { packOf?: boolean } = {}): Harness {
  return harness({
    manifest: TOOLS,
    persona: { sessions: { taint: { tools } } },
    userLevel: () => true,
    ...(o.packOf === false ? {} : { extra: { packOf } }),
  });
}

/** A pack tool's call as the runtime makes it: the guard allows it (and marks), then it ran. */
async function read(
  q: Awaited<ReturnType<typeof started>>["q"],
  tool: string,
  input: Record<string, unknown>,
) {
  const id = `read-${tool}-${Math.random()}`;
  assert.equal((await q.pre(mcpName(tool), input, id)).permissionDecision, "allow");
  await q.hook("PostToolUse", {
    tool_name: mcpName(tool),
    tool_input: input,
    tool_use_id: id,
    tool_response: "rows",
  });
}

const marks = (h: Harness, sid: string) => {
  const s = getSession(h.db, sid);
  return { outside: s?.outsideContent, sources: s?.outsideSources, privateRead: s?.privateRead };
};

const overrideRows = (h: Harness) =>
  (
    h.db.prepare("SELECT actor, decision, refs FROM audit WHERE kind = 'taint.override'").all() as Array<{
      actor: string;
      decision: string;
      refs: string;
    }>
  ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));

const MARKED = "aggregate data from mcp__fushi__acme_metrics (sessions.taint: mark)";
const ownerInGroup = { sender: OWNER, senderIsOwner: true };

describe("sessions.taint `mark`: a tool its class keeps clean marks every profile", () => {
  it("an owner session", async () => {
    const h = world({ "acme/acme_metrics": "mark" });
    const { q, sid } = await started(h, "e1", dm("is the error rate up?"));
    assert.equal(marks(h, sid).outside, false);
    await read(q, "acme_metrics", { service: "checkout" });
    assert.deepEqual(marks(h, sid), { outside: true, sources: [MARKED], privateRead: undefined });
    assert.deepEqual(overrideRows(h), [], "a mark is no trusted read");
  });

  it("a group session the owner alone spoke in", async () => {
    const h = world({ "acme/acme_metrics": "mark" });
    const { q, sid } = await started(h, "g1", grp("@FUSHI is the error rate up?", ownerInGroup));
    assert.equal(marks(h, sid).outside, false, "only the owner spoke");
    await read(q, "acme_metrics", { service: "checkout" });
    assert.deepEqual(marks(h, sid).sources, [MARKED]);
  });

  it("a coding session", async () => {
    const { h, q, sid } = await codingStarted({
      manifest: () => SPECS,
      persona: PersonaConfig.parse({ sessions: { taint: { tools: { "acme/acme_metrics": "mark" } } } }),
      packOf,
    });
    assert.equal(marks(h, sid).outside, false);
    await read(q, "acme_metrics", { service: "checkout" });
    assert.deepEqual(marks(h, sid).sources, [MARKED]);
  });

  it("a key for another pack, or no pack known (an eval replay's manager), changes nothing", async () => {
    for (const h of [
      world({ "other/acme_metrics": "mark" }),
      world({ "acme/acme_metrics": "mark" }, { packOf: false }),
    ]) {
      const { q, sid } = await started(h, "e1", dm("is the error rate up?"));
      await read(q, "acme_metrics", { service: "checkout" });
      assert.equal(marks(h, sid).outside, false);
    }
  });
});

describe("sessions.taint `clean`: a user-level tool keeps an owner session clean, nothing else", () => {
  const clean = (hash = hashOf("user_records")) => ({ "acme/user_records": { mode: "clean", hash } });

  it("an owner session stays clean, its private read is set (its web questions get the card), and the read is audited", async () => {
    const h = world(clean());
    const { q, sid } = await started(h, "e1", dm("what does user 42 have?"));
    await read(q, "user_records", { id: "42" });
    assert.deepEqual(marks(h, sid), {
      outside: false,
      sources: [],
      privateRead: "user-level data (user_records)",
    });
    assert.deepEqual(overrideRows(h), [
      {
        actor: sid,
        decision: "clean",
        refs: {
          pack: "acme",
          tool: "user_records",
          dataClass: "user-level",
          hash: hashOf("user_records"),
          sessionId: sid,
        },
      },
    ]);
    // Its data class is unchanged: the tool still says it is user-level data.
    await read(q, "user_records", { id: "43" });
    assert.equal(overrideRows(h).length, 2, "a row per read");
  });

  it("ignored in a group session, even one with user-level data on: it marks", async () => {
    const h = world(clean());
    const { q, sid } = await started(h, "g1", grp("@FUSHI what does user 42 have?", ownerInGroup));
    assert.equal(marks(h, sid).outside, false);
    await read(q, "user_records", { id: "42" });
    assert.deepEqual(marks(h, sid).sources, ["user-level data from mcp__fushi__user_records"]);
    assert.deepEqual(overrideRows(h), []);
    assert.equal(GROUP, getSession(h.db, sid)?.chatId);
  });

  it("a hash that isn't the tool's is ignored: the owner session marks", async () => {
    const h = world(clean("0123456789abcdef"));
    const { q, sid } = await started(h, "e1", dm("what does user 42 have?"));
    await read(q, "user_records", { id: "42" });
    assert.deepEqual(marks(h, sid).sources, ["user-level data from mcp__fushi__user_records"]);
    assert.deepEqual(overrideRows(h), []);
  });
});
