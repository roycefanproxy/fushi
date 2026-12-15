// Credentialed hosts (safeguards §3): an API that accepts the owner's own login token is never in any
// session's sandbox network, whichever profile, however it is listed (as an internal, doc or repo host, under
// a wider private pattern, or private and credentialed both): the sandbox denies it. Manifest tools still
// reach it through their own per-call proxy (test/hosts.test.ts, `[mac]`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approve, brief, session, world } from "./support/coding-world.ts";
import type { FakeQuery } from "./support/fake-sdk.ts";
import { dm, grp, harness, started } from "./support/sessions-world.ts";

type Network = { allowedDomains: string[]; deniedDomains?: string[] };
const networkOf = (q: FakeQuery) => (q.options.sandbox as { network: Network }).network;

const CRED = "api.corp.example";
const sessions = {
  internalHosts: ["corp.example", CRED],
  docHosts: ["docs.corp.example"],
  // Listed private too, and under the wider private `corp.example`: credentialed wins.
  hostKinds: { private: ["corp.example", CRED], credentialed: [CRED] },
};

function assertKeptOut(network: Network, label: string): void {
  for (const d of network.allowedDomains)
    assert.ok(d !== CRED && d !== `*.${CRED}` && !d.endsWith(`.${CRED}`), `${label}: ${d} allowed`);
  if (network.allowedDomains.length > 0) {
    // A wider private pattern (`*.corp.example`) is allowed: the sandbox must deny the host by name.
    assert.ok(network.deniedDomains?.includes(CRED), `${label}: ${CRED} not denied`);
    assert.ok(network.deniedDomains?.includes(`*.${CRED}`), `${label}: *.${CRED} not denied`);
  }
}

describe("credentialed hosts in session sandboxes (safeguards §3)", () => {
  it("owner and group sessions: never allowed, denied by name under a wider private pattern", async () => {
    const h = harness({ persona: { sessions } });
    const { q: owner } = await started(h, "e1", dm("hi"));
    const o = networkOf(owner);
    assert.deepEqual(o.allowedDomains, ["corp.example", "*.corp.example"]);
    assertKeptOut(o, "owner");
    const { q: group } = await started(h, "g1", grp("p99?"));
    assertKeptOut(networkOf(group), "group");
  });

  it("coding sessions: never allowed, as an internal, doc or repo host", async () => {
    const w = await world({
      fakeGit: true,
      monoExtra: `    hosts: [${CRED}]\n`,
      persona: { sessions: { ...sessions, docHosts: [CRED] } },
    });
    await approve(w, brief({ scope: "a change" }));
    const { q } = await session(w, 0);
    const n = networkOf(q);
    assert.ok(n.allowedDomains.includes("corp.example"));
    assertKeptOut(n, "coding");
  });
});
