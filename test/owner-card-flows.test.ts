// The owner-card flows, pinned (test/support/owner-cards.ts): for each feature that sends the owner a card
// with buttons, the card sent (by the owner's ID first, then into the recorded DM), a valid tap through the
// intake, the same tap again (the token is single use) and the feature's own answer to a stale tap, a tap
// whose request is unknown or whose choice it doesn't act on, a re-check against the state now, a send the
// platform refuses and a send that throws. The snapshots were made on `main` before the owner-card helper
// (src/core/adapter/owner-card.ts) replaced the hand-written plumbing; they must not change.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WriteGrants } from "../src/core/grants/index.ts";
import { HostAccess } from "../src/core/network/index.ts";
import { settle } from "./support/clock.ts";
import { assertSnapshot, cardWorld, OWNER } from "./support/owner-cards.ts";

describe("owner-card flows: host access", () => {
  it("sends, decides, ignores stale and unknown taps, re-checks the mark, and fails a card", async () => {
    const w = cardWorld();
    const notes: Array<[string, string]> = [];
    const widened: string[] = [];
    const marked = new Set<string>();
    let n = 0;
    const configFile = join(w.dir, "config.yaml");
    const hosts = new HostAccess({
      db: w.db,
      audit: w.audit,
      configFile,
      internalHosts: [],
      hostKinds: { private: [], multiTenant: [], credentialed: ["login.vendor.example"] },
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      sessions: { addNote: (s, note) => notes.push([s, note]), widened: (s) => widened.push(s) },
      outside: (s) => marked.has(s),
      now: () => w.clock.now,
      newId: () => `host_${++n}`,
      log: w.log,
    });
    w.hooks.hosts = { decide: (i) => void hosts.decide(i) };

    // Sent by the owner's ID (the DM isn't known yet), then edited with its chat's token.
    await hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "deny"), "accepted");
    // The same tap again: the token was used.
    assert.equal(await w.tap(first, "deny"), "rejected");
    // A stale tap reaching the feature (decided already), and an unknown request.
    await hosts.decide({ requestId: "host_1", choice: "deny", by: OWNER });
    await hosts.decide({ requestId: "host_nope", choice: "deny", by: OWNER });

    // Into the recorded DM now; a choice the feature doesn't act on, then a re-check: the session was
    // marked since the card was sent.
    await hosts.blocked({ sessionId: "s2", hosts: ["files.vendor.example"], source: "Bash: curl" });
    await hosts.decide({ requestId: "host_2", choice: "bogus", by: OWNER });
    marked.add("s2");
    const second = w.liveCards().at(-1);
    assert.ok(second);
    assert.equal(await w.tap(second, "allow_session"), "accepted");

    // A credentialed host's card (Deny only, its kind in the audit), tapped Allow by a forged choice: the
    // intake refuses the choice the token never offered.
    await hosts.blocked({ sessionId: "s3", hosts: ["login.vendor.example"], source: "Bash: curl" });
    const third = w.liveCards().at(-1);
    assert.ok(third);
    assert.equal(await w.tap(third, "allow_all"), "rejected");
    // Its final edit is refused by the platform (logged; the decision stands).
    w.adapter.failEdits.add(third.messageId);
    assert.equal(await w.tap(third, "deny"), "accepted");
    w.adapter.failEdits.delete(third.messageId);
    // Another card whose final edit throws.
    await hosts.blocked({ sessionId: "s6", hosts: ["c.vendor.example"], source: "Bash: curl" });
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "deny"), "accepted");

    // The platform refuses the send; then the send throws.
    w.adapter.failSends.add("approval");
    await hosts.blocked({ sessionId: "s4", hosts: ["a.vendor.example"], source: "Bash: curl" });
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await hosts.blocked({ sessionId: "s5", hosts: ["b.vendor.example"], source: "Bash: curl" });
    await settle();

    assertSnapshot("host", { notes, widened, ...(w.state(["host_requests"]) as object) });
  });
});

describe("owner-card flows: write grants", () => {
  it("sends, grants, ignores stale and unknown taps, re-checks the mark, and fails a card", async () => {
    const w = cardWorld();
    const home = join(w.dir, "home");
    for (const d of ["notes", "docs", "a", "b"]) mkdirSync(join(home, d), { recursive: true });
    const marked = new Set<string>();
    const scope: Array<string | undefined> = [];
    let n = 0;
    const grants = new WriteGrants({
      db: w.db,
      audit: w.audit,
      owner: w.owner,
      out: w.out,
      ownerId: () => OWNER,
      home,
      fushiHome: join(w.dir, "fushi"),
      scopeChanged: (s) => scope.push(s),
      outside: (s) => marked.has(s),
      now: () => w.clock.now,
      newId: (kind) => `${kind}_${++n}`,
      log: w.log,
    });
    w.hooks.grants = { decide: (i) => void grants.decide(i) };
    const outcomes: unknown[] = [];
    const ask = async (sessionId: string, folder: string) => {
      const r = grants.ask({
        sessionId,
        folder: join(home, folder),
        target: join(home, folder, "x.md"),
        source: "Write",
        outside: false,
      });
      if ("outcome" in r) void r.outcome.then((d) => outcomes.push({ requestId: r.requestId, d }));
      else outcomes.push(r);
      await settle();
      return r;
    };

    await ask("s1", "notes");
    const first = w.liveCards().at(-1);
    assert.ok(first);
    assert.equal(await w.tap(first, "session"), "accepted");
    assert.equal(await w.tap(first, "session"), "rejected");
    await grants.decide({ requestId: "request_1", choice: "always", by: OWNER });
    await grants.decide({ requestId: "request_nope", choice: "deny", by: OWNER });

    await ask("s2", "docs");
    const second = w.liveCards().at(-1);
    assert.ok(second);
    await grants.decide({ requestId: second.message.token.refId, choice: "bogus", by: OWNER });
    marked.add("s2");
    assert.equal(await w.tap(second, "always"), "accepted");

    await ask("s3", "a");
    const third = w.liveCards().at(-1);
    assert.ok(third);
    w.adapter.failEdits.add(third.messageId);
    assert.equal(await w.tap(third, "deny"), "accepted");
    w.adapter.failEdits.delete(third.messageId);
    await ask("s6", "a");
    const fourth = w.liveCards().at(-1);
    assert.ok(fourth);
    w.out.throwNextEdit = true;
    assert.equal(await w.tap(fourth, "session"), "accepted");

    w.adapter.failSends.add("approval");
    await ask("s4", "b");
    w.adapter.failSends.delete("approval");
    w.owner.throwNext = true;
    await ask("s5", "b");
    await settle();

    assertSnapshot("grant", {
      outcomes,
      scope,
      ...(w.state(["write_grant_requests", "write_grants"]) as object),
    });
  });
});
