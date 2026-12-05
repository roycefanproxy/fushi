// T7/T8 network rules: host patterns (wildcards, strict validation, the sandbox's form), Claude Code's
// host-block signal, the owner's blocked-host card and each button's effect (config.yaml updated atomically
// and audited, this session only, deny), the card rate limit, manifest `hosts`, and the manifest runner's
// sandbox refusing an undeclared host.
//
// What is really exercised: on macOS the runner tests run the real `sandbox-exec` with the generated profile
// and the real proxy, with a real `curl` inside; only the upstream is fake (a connector maps every host to a
// local server, since nothing here may reach the network). The Linux fallback is checked by its argv only.
// The SDK sandbox itself (Claude Code's) is not run: its violation block is fed to the guard as text.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import type { DaemonStatus } from "../protocol/v1.ts";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { parseCardValue } from "../src/adapters/lark/normalise.ts";
import { stateCheck } from "../src/cli/doctor.ts";
import type { CardActionEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Intake } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  aclSchema,
  internalHostsKey,
  PersonaConfig,
  RepoRegistry,
  renamedConfigKeys,
} from "../src/core/config/schema.ts";
import {
  linuxSandbox,
  macSandbox,
  NO_SANDBOX,
  parseToolsYaml,
  platformSandbox,
  runTool,
  seatbeltProfile,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { baseProfile } from "../src/core/manifests/sandbox.ts";
import {
  addInternalHost,
  blockedHosts,
  checkHostPattern,
  floorNote,
  HOST_CARD_INTERVAL_MS,
  HostAccess,
  type HostKinds,
  HostProxy,
  hostFloor,
  hostMatches,
  isLoopbackHost,
  sandboxDomains,
  violationLines,
} from "../src/core/network/index.ts";
import {
  type Db,
  decideHostRequest,
  getHostRequest,
  insertHostRequest,
  openRegistry,
} from "../src/core/registry/index.ts";
import { HOMES } from "./support/homes.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";

// ---- host patterns ----

describe("host patterns", () => {
  it("accepts names, one leading *. label and exact IPv4 addresses", () => {
    for (const [p, kind] of [
      ["example.com", "name"],
      ["code.corp.example", "name"],
      ["*.example.com", "wildcard"],
      ["*.svc.corp.example", "wildcard"],
      ["10.1.2.3", "ip"],
      ["localhost", "name"],
    ] as const)
      assert.deepEqual(checkHostPattern(p), { ok: true, kind }, p);
  });

  it("refuses a bare *, other wildcards, single-label wildcards, partial IPs, IPv6, ports, CIDR, upper case", () => {
    for (const p of [
      "*",
      "*.",
      "*.com",
      "**.example.com",
      "a.*.example.com",
      "*example.com",
      "example.*",
      "*.*.example.com",
      "*.10.0.0.1",
      "10.0.0",
      "10.0.0.256",
      "999.1.1.1",
      "::1",
      "[::1]",
      "example.com:443",
      "10.0.0.0/8",
      "https://example.com",
      "Example.com",
      "-bad.example",
      "",
    ])
      assert.equal(checkHostPattern(p).ok, false, p);
  });

  it("matches: a name itself and its subdomains, a wildcard subdomains only, an IP only itself", () => {
    assert.ok(hostMatches("example.com", "example.com"));
    assert.ok(hostMatches("a.b.example.com", "example.com"));
    assert.ok(!hostMatches("badexample.com", "example.com"));
    assert.ok(hostMatches("a.example.com", "*.example.com"));
    assert.ok(hostMatches("A.Example.com.", "*.example.com"));
    assert.ok(!hostMatches("example.com", "*.example.com"));
    assert.ok(hostMatches("10.1.2.3", "10.1.2.3"));
    assert.ok(!hostMatches("10.1.2.4", "10.1.2.3"));
    // A name or wildcard never matches an IP written out.
    assert.ok(!hostMatches("10.1.2.3", "*.2.3"));
    assert.ok(!hostMatches("[::1]", "*.example.com"));
  });

  it("this machine: localhost and its subdomains, 127.0.0.0/8, 0.0.0.0/8, ::1, :: and their IPv4-mapped forms", () => {
    for (const h of [
      "localhost",
      "LOCALHOST.",
      "api.localhost",
      "127.0.0.1",
      "127.255.0.9",
      "0.0.0.0",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::127.0.0.1",
    ])
      assert.ok(isLoopbackHost(h), h);
    for (const h of [
      "example.org",
      "localhost.example.org",
      "mylocalhost",
      "128.0.0.1",
      "10.0.0.5",
      "2001:db8::1",
      "::ffff:10.0.0.1",
      "1::",
      "::1::",
      "",
    ])
      assert.ok(!isLoopbackHost(h), h);
  });

  it("goes to the SDK sandbox as allowedDomains: names also as *.name, wildcards and IPs as is", () => {
    assert.deepEqual(sandboxDomains(["corp.example", "*.dev.example", "10.1.2.3"]), [
      "corp.example",
      "*.corp.example",
      "*.dev.example",
      "10.1.2.3",
    ]);
  });

  it("the persona config takes them in internalHosts and publicDocHosts (default empty) and refuses bad ones", () => {
    const ok = PersonaConfig.parse({
      sessions: { internalHosts: ["corp.example", "*.svc.example"], publicDocHosts: ["docs.example.org"] },
    });
    assert.deepEqual(ok.sessions.internalHosts, ["corp.example", "*.svc.example"]);
    assert.deepEqual(PersonaConfig.parse({}).sessions.publicDocHosts, []);
    for (const bad of [["*"], ["*.com"], ["a.*.example"], ["x.example", "x.example"], ["10.0.0.0/8"]])
      assert.equal(PersonaConfig.safeParse({ sessions: { internalHosts: bad } }).success, false, String(bad));
    assert.equal(PersonaConfig.safeParse({ sessions: { publicDocHosts: ["*"] } }).success, false);
  });
});

// ---- the violation signal ----

describe("Claude Code's sandbox violation block", () => {
  const out = (body: string) => `partial output\n<sandbox_violations>\n${body}\n</sandbox_violations>`;

  it("reads the hosts of network-outbound and http-request denials, each once, local ones left out", () => {
    const text = out(
      [
        "deny network-outbound api.vendor.example:443 (host is not on the allow list)",
        "deny network-outbound api.vendor.example:80 (host is not on the allow list)",
        "deny http-request GET http://files.vendor.example/a?b (host is not on the allow list)",
        "deny http-request CONNECT git.vendor.example:443 (denied by sandbox policy)",
        "deny network-outbound 127.0.0.1:5432 (host is not on the allow list)",
        "deny file-write /etc/hosts",
        "deny network-outbound not_a_host!:1 (x)",
      ].join("\n"),
    );
    assert.deepEqual(blockedHosts(text), [
      "api.vendor.example",
      "files.vendor.example",
      "git.vendor.example",
    ]);
  });

  it("reads only the last block that starts a line, as Claude Code does", () => {
    const text = `echo "x <sandbox_violations>deny network-outbound fake.example:1 (y)</sandbox_violations>"\n${out("deny network-outbound real.example:443 (z)")}`;
    assert.deepEqual(blockedHosts(text), ["real.example"]);
    assert.deepEqual(violationLines("no block here"), []);
    assert.deepEqual(blockedHosts(""), []);
  });
});

// ---- the blocked-host card ----

const NOW0 = new Date("2026-11-12T10:00:00.000Z");
const HOME = "home";
const OWNER = f("owner");
const acl = aclSchema(["fake"]).parse({ owner: { id: OWNER, tenantId: f(HOME) }, chats: [] });

function cardSetup(
  configText?: string,
  marked: Set<string> = new Set(),
  net: { internalHosts?: string[]; hostKinds?: HostKinds } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "fushi-hosts-"));
  const db: Db = openRegistry(join(dir, "registry", "fushi.sqlite"));
  const configFile = join(dir, "config.yaml");
  // An explicit mode: a coding sandbox's umask (077) would turn the write's 0o640 into 0o600.
  if (configText !== undefined) {
    writeFileSync(configFile, configText);
    chmodSync(configFile, 0o640);
  }
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {}, now: () => NOW0 });
  adapter.addDm("dm", "owner", HOME);
  const clock = { now: NOW0 };
  const audit = new AuditLog(db, { now: () => clock.now });
  const out = new ChatOut({ adapter: () => adapter, acl: () => acl });
  const owner = new OwnerDm({ db, adapter: () => adapter, out, acl: () => acl, audit, now: () => clock.now });
  const notes: Array<[string, string]> = [];
  const widened: string[] = [];
  let n = 0;
  const hosts = new HostAccess({
    db,
    audit,
    configFile,
    internalHosts: net.internalHosts ?? PersonaConfig.parse({}).sessions.internalHosts,
    ...(net.hostKinds ? { hostKinds: net.hostKinds } : {}),
    owner,
    out,
    ownerId: () => acl.owner.id,
    sessions: { addNote: (s, note) => notes.push([s, note]), widened: (s) => widened.push(s) },
    outside: (s) => marked.has(s),
    now: () => clock.now,
    newId: () => `host_${++n}`,
  });
  const intake = new Intake({
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    router: { route: () => {} },
    commands: {
      command: () => {},
      stopAll: () => {},
      startAll: () => {},
      nonOwnerClicks: () => {},
      cardClick: () => {},
      groupAdded: () => {},
      outsideMemberJoined: () => {},
      arrivedWhileAway: () => {},
    },
    approvals: { decide: () => {} },
    hosts: { decide: (i) => void hosts.decide(i) },
    now: () => clock.now,
  });
  type Approval = Extract<OutboundMessage, { form: "approval" }>;
  const cards = () =>
    adapter.sent
      .filter((x) => x.message.form === "approval")
      .map((x) => ({ op: x.op, chat: x.chat, id: x.messageId, message: x.message as Approval }));
  /** The cards sent, by message (a card sent by the owner's ID is edited at once with its chat's token). */
  const sentCards = () => [...new Set(cards().map((c) => c.id))];
  /** The newest version of the newest card that still has buttons. */
  const live = () =>
    cards()
      .filter((c) => c.message.buttons.length > 0)
      .at(-1);
  let clicks = 0;
  const click = async (choice: string, by = OWNER, which = live()) => {
    assert.ok(which);
    const event: CardActionEvent = {
      type: "card_action",
      dedupId: f(`click-${++clicks}`),
      receivedAt: clock.now.toISOString(),
      chatId: f(which.chat),
      messageId: f(which.id),
      actorId: by,
      tenantId: f(HOME),
      value: { ...which.message.token, choice },
    };
    const r = await intake.handle(event);
    await new Promise((res) => setImmediate(res));
    return r;
  };
  const audits = (kind: string) =>
    (
      db
        .prepare("SELECT actor, decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
        .all(kind) as Array<{
        actor: string;
        decision: string;
        reason: string | null;
        refs: string;
      }>
    ).map((r) => ({
      actor: r.actor,
      decision: r.decision,
      refs: JSON.parse(r.refs) as Record<string, unknown>,
    }));
  return { dir, db, configFile, hosts, clock, notes, widened, cards, sentCards, live, click, audits, marked };
}

// ---- the old key, sessions.companyHosts ----

describe("sessions.companyHosts, the old name of sessions.internalHosts", () => {
  const HOSTS = ["corp.example", "*.svc.example", "10.1.2.3"];

  it("loads and behaves as the new key: the same hosts, the same everything else", () => {
    const old = PersonaConfig.parse({ sessions: { companyHosts: HOSTS } });
    const now = PersonaConfig.parse({ sessions: { internalHosts: HOSTS } });
    const { companyHosts, ...rest } = old.sessions;
    assert.deepEqual(companyHosts, HOSTS, "kept only to know which key the file has");
    assert.deepEqual({ ...old, sessions: rest }, now);
    assert.equal(internalHostsKey(old.sessions), "companyHosts");
    assert.equal(internalHostsKey(now.sessions), "internalHosts");
    for (const bad of [["*"], ["x.example", "x.example"]])
      assert.equal(PersonaConfig.safeParse({ sessions: { companyHosts: bad } }).success, false, String(bad));
  });

  it("both keys: merged, the new key's hosts first, each host once, at most 200 together", () => {
    const both = PersonaConfig.parse({
      sessions: { internalHosts: ["a.example", "b.example"], companyHosts: ["b.example", "c.example"] },
    });
    assert.deepEqual(both.sessions.internalHosts, ["a.example", "b.example", "c.example"]);
    const many = (p: string, n: number) => Array.from({ length: n }, (_, i) => `h${i}.${p}.example`);
    assert.ok(
      PersonaConfig.safeParse({ sessions: { internalHosts: many("a", 100), companyHosts: many("a", 150) } })
        .success,
      "200 hosts once duplicates are dropped",
    );
    const over = PersonaConfig.safeParse({
      sessions: { internalHosts: many("a", 100), companyHosts: many("b", 101) },
    });
    assert.ok(!over.success);
    assert.match(over.error.message, /at most 200 hosts in sessions\.internalHosts and its old name/);
  });

  it("is named once for the start log and once by fushi doctor", () => {
    const old = PersonaConfig.parse({ sessions: { companyHosts: HOSTS, internalHosts: ["d.example"] } });
    const renamed = renamedConfigKeys(old);
    assert.deepEqual(renamed, [{ old: "sessions.companyHosts", now: "sessions.internalHosts" }]);
    assert.deepEqual(renamedConfigKeys(PersonaConfig.parse({ sessions: { internalHosts: HOSTS } })), []);
    const status = {
      state: "running",
      stopped: false,
      limited: false,
      adapters: [],
      approvalsPending: 0,
      configRenamed: renamed,
    } as unknown as DaemonStatus;
    const lines = stateCheck(status, new Date()).filter((c) => /companyHosts/.test(c.detail));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.level, "warn");
    assert.match(
      lines[0]?.detail ?? "",
      /^config\.yaml uses `sessions\.companyHosts`, the old name of `sessions\.internalHosts` \(read as it\): `fushi config migrate` renames it/,
    );
    assert.deepEqual(
      stateCheck({ ...status, configRenamed: undefined } as unknown as DaemonStatus, new Date()).map(
        (c) => c.level,
      ),
      ["ok"],
    );
  });

  it("Allow for sessions adds to the old key while the file has it, never the new one beside it", async () => {
    const original = "sessions:\n  # ours\n  companyHosts:\n    - corp.example\n";
    const t = cardSetup(original, new Set(), { internalHosts: ["corp.example"] });
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    // The card names the key the file has.
    assert.match(
      t.live()?.message.reasons.join("\n") ?? "",
      /added to sessions\.companyHosts in config\.yaml/,
    );
    assert.equal(await t.click("allow_all"), "accepted");
    const raw = parseYaml(readFileSync(t.configFile, "utf8")) as { sessions: Record<string, unknown> };
    assert.deepEqual(raw.sessions.companyHosts, ["corp.example", "api.vendor.example"]);
    assert.ok(!("internalHosts" in raw.sessions), "no second key");
    assert.deepEqual(raw.sessions.hostKinds, { private: ["api.vendor.example"] });
    assert.match(readFileSync(t.configFile, "utf8"), /# ours/);
    assert.equal(t.audits("network.host_allowed")[0]?.refs.key, "sessions.companyHosts");
    assert.ok(t.hosts.internalHosts().includes("api.vendor.example"));
    // A tainted session's card names it too.
    const m = cardSetup(original, new Set(["s1"]));
    await m.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.match(
      m.live()?.message.reasons.join("\n") ?? "",
      /add it to sessions\.companyHosts at the terminal/,
    );
    // A file with the new key (or neither) gets the new key.
    const n = cardSetup("sessions:\n  internalHosts: [corp.example]\n");
    await n.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.match(
      n.live()?.message.reasons.join("\n") ?? "",
      /added to sessions\.internalHosts in config\.yaml/,
    );
    await n.click("allow_all");
    assert.equal(n.audits("network.host_allowed")[0]?.refs.key, "sessions.internalHosts");
  });

  it("both keys in the file: a host either lists isn't added again; a new one goes to the old key", () => {
    const t = cardSetup("sessions:\n  internalHosts: [a.example]\n  companyHosts: [b.example]\n");
    const lists = () => {
      const raw = parseYaml(readFileSync(t.configFile, "utf8")) as { sessions: Record<string, unknown> };
      return [raw.sessions.internalHosts, raw.sessions.companyHosts];
    };
    for (const h of ["a.example", "b.example"]) {
      const r = addInternalHost(t.configFile, h);
      assert.equal(r.added, false, h);
      assert.deepEqual(r.hosts, ["a.example", "b.example"]);
    }
    assert.deepEqual(lists(), [["a.example"], ["b.example"]]);
    const r = addInternalHost(t.configFile, "c.example");
    assert.deepEqual(
      [r.added, r.key, r.hosts],
      [true, "companyHosts", ["a.example", "b.example", "c.example"]],
    );
    assert.deepEqual(lists(), [["a.example"], ["b.example", "c.example"]]);
    assert.equal(addInternalHost(t.configFile, "c.example").added, false);
  });

  it("the start note names the key the file has", () => {
    const company = { domains: ["example-corp.test"], internalHosts: ["corp.example"] };
    const kinds = { private: ["corp.example"], multiTenant: [] };
    assert.match(
      floorNote(["corp.example"], kinds, { ...company, internalHostsKey: "sessions.companyHosts" }) ?? "",
      /^Not under company\.domains \(a typo\?\), in sessions\.companyHosts: corp\.example\./,
    );
    assert.match(
      floorNote(["corp.example"], kinds, company) ?? "",
      /, in sessions\.internalHosts: corp\.example\./,
    );
  });
});

describe("the blocked-host card", () => {
  it("goes to the owner's DM once, naming the host and the sanitised tool, with three buttons", async () => {
    const t = cardSetup();
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.equal(t.sentCards().length, 1);
    const c = t.live();
    assert.ok(c);
    assert.equal(c.chat, "dm");
    assert.match(c.message.summary, /`api\.vendor\.example` \(from `Bash: curl`\)/);
    assert.deepEqual(
      c.message.buttons.map((b) => [b.label, b.choice]),
      [
        ["Allow for sessions", "allow_all"],
        ["Allow for this session", "allow_session"],
        ["Deny", "deny"],
      ],
    );
    assert.equal(c.message.token.purpose, "host");
    // The Lark adapter reads the purpose back from a button value.
    assert.equal(
      parseCardValue({
        fushi: "1",
        p: "host",
        r: c.message.token.refId,
        h: c.message.token.hash,
        n: c.message.token.nonce,
        c: "deny",
      })?.purpose,
      "host",
    );
    assert.deepEqual(
      t.audits("network.host_blocked").map((a) => a.decision),
      ["card_sent"],
    );
  });

  it("Allow for sessions: fushid adds the host to config.yaml atomically (comments kept), audited, note, restart", async () => {
    const original =
      "# FUSHI persona config\nsessions:\n  # our own hosts\n  internalHosts:\n    - corp.example\n  warmMinutes: 20\n";
    const t = cardSetup(original);
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.equal(await t.click("allow_all"), "accepted");
    const text = readFileSync(t.configFile, "utf8");
    assert.match(text, /# FUSHI persona config/);
    assert.match(text, /# our own hosts/);
    const parsed = PersonaConfig.parse((await import("yaml")).parse(text));
    assert.deepEqual(parsed.sessions.internalHosts, ["corp.example", "api.vendor.example"]);
    assert.equal(parsed.sessions.warmMinutes, 20);
    assert.equal(statSync(t.configFile).mode & 0o777, 0o640);
    assert.deepEqual(
      readdirSync(t.dir).filter((n) => n.endsWith(".tmp")),
      [],
      "no temp file left",
    );
    assert.ok(t.hosts.internalHosts().includes("api.vendor.example"));
    // Every session's list has it now, not only the one that asked.
    assert.ok(t.hosts.sessionHosts("s2").includes("api.vendor.example"));
    const [a] = t.audits("network.host_allowed");
    assert.equal(a?.decision, "allowed_all");
    assert.equal(a?.actor, OWNER);
    assert.equal(a?.refs.host, "api.vendor.example");
    assert.equal(a?.refs.file, t.configFile);
    assert.deepEqual(t.widened, ["s1"]);
    assert.match(t.notes[0]?.[1] ?? "", /allowed api\.vendor\.example for every session.*retry/);
    assert.equal(getHostRequest(t.db, "host_1")?.status, "allowed_all");
    // The card is edited to its outcome, with no buttons.
    const edit = t.cards().at(-1);
    assert.equal(edit?.op, "edit");
    assert.equal(edit?.message.buttons.length, 0);
    assert.match(edit?.message.resolved ?? "", /Allowed for sessions/);
    // The token is single use: a second click on the card as it was is rejected, nothing changes.
    const used = t
      .cards()
      .filter((c) => c.message.buttons.length > 0)
      .at(-1);
    assert.equal(await t.click("deny", OWNER, used), "rejected");
    assert.equal(t.widened.length, 1);
  });

  it("Allow for sessions with no config.yaml yet creates it, valid, owner-only", async () => {
    const t = cardSetup();
    await t.hosts.blocked({ sessionId: "s1", hosts: ["*.nope", "api.vendor.example"], source: "Bash: curl" });
    await t.click("allow_all");
    assert.ok(existsSync(t.configFile));
    assert.equal(statSync(t.configFile).mode & 0o777, 0o600);
    const parsed = PersonaConfig.parse((await import("yaml")).parse(readFileSync(t.configFile, "utf8")));
    assert.deepEqual(parsed.sessions.internalHosts, ["api.vendor.example"]);
  });

  it("a config.yaml the result would make invalid is left untouched, the failure audited and shown", async () => {
    const original = "sessions:\n  internalHosts: corp.example\n";
    const t = cardSetup(original);
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    await t.click("allow_all");
    assert.equal(readFileSync(t.configFile, "utf8"), original);
    assert.deepEqual(
      t.audits("network.host_allowed").map((a) => a.decision),
      ["failed"],
    );
    assert.deepEqual(t.widened, []);
    assert.match(t.cards().at(-1)?.message.resolved ?? "", /Not changed/);
    assert.throws(() => addInternalHost(t.configFile, "*"), /not a host pattern/);
  });

  it("Allow for this session: only that session gets the host; config.yaml untouched", async () => {
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n");
    const before = readFileSync(t.configFile, "utf8");
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    await t.click("allow_session");
    assert.equal(readFileSync(t.configFile, "utf8"), before);
    assert.ok(t.hosts.sessionHosts("s1").includes("api.vendor.example"));
    assert.ok(!t.hosts.sessionHosts("s2").includes("api.vendor.example"));
    assert.ok(!t.hosts.internalHosts().includes("api.vendor.example"));
    assert.deepEqual(t.widened, ["s1"]);
    assert.match(t.notes[0]?.[1] ?? "", /this session only/);
    assert.deepEqual(
      t.audits("network.host_allowed").map((a) => a.decision),
      ["allowed_session"],
    );
  });

  it("safeguards §3: a marked session's card offers no allow; a forged allow click is refused", async () => {
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n", new Set(["s1"]));
    const before = readFileSync(t.configFile, "utf8");
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    const c = t.live();
    assert.ok(c);
    assert.deepEqual(
      c.message.buttons.map((b) => [b.label, b.choice]),
      [["Deny", "deny"]],
    );
    assert.match(c.message.reasons.join("\n"), /read outside content, so no allow is offered/);
    // The token offers only `deny`: an allow click is rejected at the intake.
    assert.equal(await t.click("allow_all"), "rejected");
    assert.equal(readFileSync(t.configFile, "utf8"), before);
    assert.deepEqual(t.widened, []);
  });

  it("safeguards §3: an allow tapped after the session was marked allows nothing (decided again)", async () => {
    const marked = new Set<string>();
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n", marked);
    const before = readFileSync(t.configFile, "utf8");
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    marked.add("s1");
    await t.click("allow_all");
    assert.equal(readFileSync(t.configFile, "utf8"), before);
    assert.ok(!t.hosts.internalHosts().includes("api.vendor.example"));
    assert.deepEqual(t.widened, []);
    assert.equal(getHostRequest(t.db, "host_1")?.status, "denied");
    assert.match(t.notes[0]?.[1] ?? "", /stays blocked: this session has read outside content/);
    assert.deepEqual(
      t.audits("network.host_allowed").map((a) => a.decision),
      ["refused_tainted"],
    );
  });

  it("safeguards §3: a marked session's hosts never include what was allowed for it alone", async () => {
    const marked = new Set<string>();
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n", marked);
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    await t.click("allow_session");
    assert.ok(t.hosts.sessionHosts("s1").includes("api.vendor.example"));
    marked.add("s1");
    assert.ok(!t.hosts.sessionHosts("s1").includes("api.vendor.example"));
  });

  it("Deny: audited, the session told not to retry, nothing widened", async () => {
    const t = cardSetup();
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    await t.click("deny");
    assert.deepEqual(t.widened, []);
    assert.deepEqual(t.hosts.sessionHosts("s1"), []);
    assert.match(t.notes[0]?.[1] ?? "", /denied access to api\.vendor\.example\. Don't retry/);
    assert.deepEqual(
      t.audits("network.host_allowed").map((a) => a.decision),
      ["denied"],
    );
    assert.equal(getHostRequest(t.db, "host_1")?.status, "denied");
  });

  it("only the owner's click counts", async () => {
    const t = cardSetup();
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.equal(await t.click("allow_all", f("bob")), "ignored");
    assert.deepEqual(t.widened, []);
    assert.equal(getHostRequest(t.db, "host_1")?.status, "pending");
  });

  it("rate limit: one card per host per hour; an allowed host gets none", async () => {
    const t = cardSetup();
    const b = { sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" };
    await t.hosts.blocked(b);
    await t.hosts.blocked({ ...b, sessionId: "s2" });
    t.clock.now = new Date(NOW0.getTime() + HOST_CARD_INTERVAL_MS - 1000);
    await t.hosts.blocked(b);
    assert.equal(t.sentCards().length, 1);
    // Another host is its own count.
    await t.hosts.blocked({ ...b, hosts: ["other.vendor.example"] });
    assert.equal(t.sentCards().length, 2);
    t.clock.now = new Date(NOW0.getTime() + HOST_CARD_INTERVAL_MS + 1000);
    await t.hosts.blocked(b);
    assert.equal(t.sentCards().length, 3);
    assert.deepEqual(
      t.audits("network.host_blocked").map((a) => a.decision),
      ["card_sent", "rate_limited", "rate_limited", "card_sent", "card_sent"],
    );
    // Once allowed for the session, a refusal of the same host is no card (a tap can't fix it).
    await t.click("allow_session");
    t.clock.now = new Date(NOW0.getTime() + 3 * HOST_CARD_INTERVAL_MS);
    await t.hosts.blocked(b);
    assert.equal(t.sentCards().length, 3);
    assert.equal(t.audits("network.host_blocked").at(-1)?.decision, "already_allowed");
  });
});

// ---- manifest hosts and the runner's sandbox ----

const baseTool = {
  description: "Fetch a URL.",
  args: { url: { type: "pattern", regex: "https?://[a-z0-9.:/_-]+", maxLen: 200 } },
  command: ["/usr/bin/curl", "-sS", "-m", "5", "{url}"],
  timeoutMs: 15_000,
  cap: { bytes: 65536, lines: 100 },
  dataClass: "docs",
  profiles: ["owner"],
};

describe("the network floor (safeguards §3)", () => {
  const kinds: HostKinds = {
    private: ["corp.example", "*.dev.example", "10.1.2.3"],
    multiTenant: ["npm.corp.example", "api.saas.example"],
  };

  it("a sandbox reaches only hosts a private kind covers; multi-tenant ones are denied; the rest are unclassified", () => {
    const f = hostFloor(
      [
        "corp.example",
        "wiki.corp.example",
        "*.svc.corp.example",
        "npm.corp.example",
        "a.dev.example",
        "dev.example",
        "10.1.2.3",
        "10.1.2.4",
        "api.saas.example",
        "other.example",
      ],
      kinds,
    );
    assert.deepEqual(f.allowed, [
      "corp.example",
      "wiki.corp.example",
      "*.svc.corp.example",
      "a.dev.example",
      "10.1.2.3",
    ]);
    assert.deepEqual(f.denied, ["npm.corp.example", "api.saas.example"]);
    // `*.dev.example` covers its subdomains, not dev.example itself; an IP only itself; nothing is guessed.
    assert.deepEqual(f.unclassified, ["dev.example", "10.1.2.4", "other.example"]);
    // The owner's tap for one session makes its host private for it; never a multi-tenant one.
    assert.deepEqual(
      hostFloor(["x.example", "api.saas.example"], kinds, ["x.example", "api.saas.example"]).allowed,
      ["x.example"],
    );
  });

  it("the old config shape loads, and every host it lists is unclassified (fail closed), named in the start note", () => {
    const old = PersonaConfig.parse({ sessions: { internalHosts: ["corp.example", "code.corp.example"] } });
    assert.deepEqual(old.sessions.hostKinds, { private: [], multiTenant: [], credentialed: [] });
    assert.deepEqual(hostFloor(old.sessions.internalHosts, old.sessions.hostKinds).allowed, []);
    const note = floorNote(old.sessions.internalHosts, old.sessions.hostKinds);
    assert.match(note ?? "", /These hosts aren't classified, so no session's sandbox reaches them/);
    assert.match(note ?? "", /corp\.example, code\.corp\.example/);
    assert.match(
      note ?? "",
      /sessions\.hostKinds\.private .*, sessions\.hostKinds\.multiTenant .* or sessions\.hostKinds\.credentialed/,
    );
    assert.equal(floorNote(["corp.example"], { private: ["corp.example"], multiTenant: [] }), undefined);
    assert.throws(
      () => PersonaConfig.parse({ sessions: { hostKinds: { private: ["*"] } } }),
      /a bare \* would allow every host/,
    );
  });

  it("a host under company.domains no kind classifies gets the company line and stays multi-tenant; explicit kinds win", () => {
    const c = PersonaConfig.parse({
      company: { domains: ["example-corp.test"] },
      sessions: {
        internalHosts: [
          "wiki.example-corp.test",
          "*.svc.example-corp.test",
          "example-corp.test",
          "corp.example",
        ],
        docHosts: ["docs.example-corp.test", "docs.vendor.example"],
        hostKinds: {
          private: ["docs.example-corp.test"],
          multiTenant: ["pkg.example-corp.test"],
          credentialed: ["api.example-corp.test"],
        },
      },
    });
    const listed = [
      ...c.sessions.internalHosts,
      ...c.sessions.docHosts,
      "pkg.example-corp.test",
      "api.example-corp.test",
    ];
    const kinds = c.sessions.hostKinds;
    // Reachability is the floor's alone: company.domains makes nothing private.
    const f = hostFloor(listed, kinds);
    assert.deepEqual(f.allowed, ["docs.example-corp.test"]);
    assert.deepEqual(f.unclassified, [
      "wiki.example-corp.test",
      "*.svc.example-corp.test",
      "example-corp.test",
      "corp.example",
      "docs.vendor.example",
    ]);
    assert.deepEqual(hostFloor(listed, kinds), hostFloor(listed, kinds, []));
    const note = floorNote(listed, kinds, {
      domains: c.company.domains,
      internalHosts: c.sessions.internalHosts,
    });
    const [ours, others, typo] = (note ?? "").split("\n\n");
    assert.equal(
      ours,
      "Internal hosts `wiki.example-corp.test`, `*.svc.example-corp.test`, `example-corp.test` aren't classified yet: list each under sessions.hostKinds.private if outsiders can't read what they receive, or sessions.hostKinds.credentialed if they take your login, then restart FUSHI. Until then no session's sandbox reaches them (counted as multi-tenant).",
    );
    // The hosts outside your organisation's domains keep the general line; the classified ones are in neither.
    assert.match(others ?? "", /^These hosts aren't classified, .*: corp\.example, docs\.vendor\.example\./);
    for (const h of ["docs.example-corp.test", "pkg.example-corp.test", "api.example-corp.test"])
      assert.doesNotMatch(note ?? "", new RegExp(`\\b${h.replaceAll(".", "\\.")}\\b`), h);
    // An internal host outside every company.domains entry is named, informational only.
    assert.equal(
      typo,
      "Not under company.domains (a typo?), in sessions.internalHosts: corp.example. Nothing changes: just a check.",
    );
    // One host: the singular line, word for word.
    assert.equal(
      floorNote(
        ["wiki.example-corp.test"],
        { private: [], multiTenant: [] },
        { domains: ["example-corp.test"] },
      ),
      "Internal host `wiki.example-corp.test` isn't classified yet: list it under sessions.hostKinds.private if outsiders can't read what it receives, or sessions.hostKinds.credentialed if it takes your login, then restart FUSHI. Until then no session's sandbox reaches it (counted as multi-tenant).",
    );
    // Classified explicitly (any kind): no company.domains line, and the kind decides.
    for (const k of [
      { private: ["example-corp.test"], multiTenant: [] },
      { private: [], multiTenant: ["wiki.example-corp.test"] },
      { private: [], multiTenant: [], credentialed: ["*.example-corp.test"] },
    ])
      assert.equal(floorNote(["wiki.example-corp.test"], k, { domains: ["example-corp.test"] }), undefined);
    // No company.domains: the note is as before, and no typo check runs.
    assert.equal(
      floorNote(
        ["wiki.example-corp.test"],
        { private: [], multiTenant: [] },
        { domains: [], internalHosts: ["x.example"] },
      ),
      floorNote(["wiki.example-corp.test"], { private: [], multiTenant: [] }),
    );
    // Everything classified and every internal host under a domain: nothing to say.
    assert.equal(
      floorNote(
        ["wiki.example-corp.test", "10.1.2.3"],
        { private: ["example-corp.test", "10.1.2.3"], multiTenant: [] },
        {
          domains: ["example-corp.test"],
          internalHosts: ["wiki.example-corp.test", "10.1.2.3"],
        },
      ),
      undefined,
    );
  });

  it("a multi-tenant host gets no card; an internal host outside the floor gets a note, not a card", async () => {
    const t = cardSetup("sessions:\n  internalHosts: [corp.example, wiki.other.example]\n", new Set(), {
      internalHosts: ["corp.example", "wiki.other.example"],
      hostKinds: kinds,
    });
    await t.hosts.blocked({ sessionId: "s1", hosts: ["npm.corp.example"], source: "Bash: npm" });
    await t.hosts.blocked({ sessionId: "s1", hosts: ["wiki.other.example"], source: "Bash: curl" });
    assert.equal(t.sentCards().length, 0);
    assert.deepEqual(
      t.audits("network.host_blocked").map((a) => a.decision),
      ["multi_tenant", "not_private"],
    );
    assert.match(t.notes[0]?.[1] ?? "", /npm\.corp\.example is multi-tenant .* Use a pack tool/);
    assert.match(t.notes[1]?.[1] ?? "", /isn't classified private/);
  });

  it("Allow for sessions classifies the host private (its tap says so); a session's own hosts are private for it", async () => {
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n", new Set(), {
      internalHosts: ["corp.example"],
      hostKinds: { private: ["corp.example"], multiTenant: [] },
    });
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.vendor.example"], source: "Bash: curl" });
    assert.match(
      t.live()?.message.reasons.join("\n") ?? "",
      /as a private host \(sessions\.hostKinds\.private\)/,
    );
    await t.click("allow_all");
    const cfg = PersonaConfig.parse(parseYaml(readFileSync(t.configFile, "utf8")));
    assert.ok(cfg.sessions.internalHosts.includes("api.vendor.example"));
    assert.ok(cfg.sessions.hostKinds.private.includes("api.vendor.example"));
    assert.ok(t.hosts.floor("s1", ["api.vendor.example"]).allowed.includes("api.vendor.example"));
    await t.hosts.blocked({ sessionId: "s2", hosts: ["one.vendor.example"], source: "Bash: curl" });
    await t.click("allow_session");
    assert.deepEqual(
      t.hosts.floor("s2", t.hosts.sessionHosts("s2")).allowed.includes("one.vendor.example"),
      true,
    );
    assert.equal(t.hosts.floor("s1", ["one.vendor.example"]).allowed.length, 0, "not another session's");
    // A tainted session's own hosts aren't even in its list.
    t.marked.add("s2");
    assert.ok(!t.hosts.floor("s2", t.hosts.sessionHosts("s2")).allowed.includes("one.vendor.example"));
  });
});

describe("credentialed hosts (safeguards §3): an API that takes the owner's login", () => {
  // `api.corp.example` accepts the owner's login token; `*.tok.example` every subdomain of tok.example.
  const yaml = [
    "sessions:",
    "  internalHosts: [corp.example, api.corp.example]",
    "  hostKinds:",
    "    private: [corp.example]",
    "    credentialed: [api.corp.example, '*.tok.example']",
    "",
  ].join("\n");
  const kinds = PersonaConfig.parse(parseYaml(yaml)).sessions.hostKinds;
  const net = { internalHosts: ["corp.example", "api.corp.example"], hostKinds: kinds };

  it("the key loads (empty by default); a host listed private and credentialed counts as credentialed", () => {
    assert.deepEqual(PersonaConfig.parse({}).sessions.hostKinds.credentialed, []);
    const both = PersonaConfig.parse({
      sessions: {
        hostKinds: {
          private: ["corp.example", "api.corp.example", "a.tok.example"],
          credentialed: ["api.corp.example", "*.tok.example"],
        },
      },
    }).sessions.hostKinds;
    assert.deepEqual(both.private, ["corp.example"]);
    assert.deepEqual(both.credentialed, ["api.corp.example", "*.tok.example"]);
    assert.throws(
      () => PersonaConfig.parse({ sessions: { hostKinds: { credentialed: ["*"] } } }),
      /a bare \* would allow every host/,
    );
  });

  it("never in a sandbox's allowed list, denied even under a wider private pattern, whatever a session was allowed", () => {
    const f = hostFloor(
      ["corp.example", "api.corp.example", "v2.api.corp.example", "a.tok.example"],
      { ...kinds, private: ["corp.example", "api.corp.example", "a.tok.example"] },
      ["api.corp.example", "a.tok.example"],
    );
    assert.deepEqual(f.allowed, ["corp.example"]);
    assert.deepEqual(f.unclassified, []);
    assert.deepEqual(f.denied, ["api.corp.example", "*.tok.example"]);
    // The sandbox takes them as deniedDomains: `*.corp.example` would otherwise let api.corp.example through.
    assert.deepEqual(sandboxDomains(f.denied), ["api.corp.example", "*.api.corp.example", "*.tok.example"]);
  });

  it("its card offers only Deny, and an allow click is refused", async () => {
    const t = cardSetup(yaml, new Set(), net);
    const before = readFileSync(t.configFile, "utf8");
    await t.hosts.blocked({ sessionId: "s1", hosts: ["api.corp.example"], source: "Bash: curl" });
    await t.hosts.blocked({ sessionId: "s2", hosts: ["x.tok.example"], source: "Bash: curl" });
    assert.equal(t.sentCards().length, 2);
    for (const c of t.cards().filter((x) => x.message.buttons.length > 0))
      assert.deepEqual(
        c.message.buttons.map((b) => [b.label, b.choice]),
        [["Deny", "deny"]],
      );
    assert.match(t.live()?.message.reasons.join("\n") ?? "", /credentialed, so no allow is offered/);
    assert.match(t.notes[0]?.[1] ?? "", /api\.corp\.example takes the owner's own login/);
    // The token offers only `deny`: an allow click is rejected at the intake.
    assert.equal(await t.click("allow_all"), "rejected");
    assert.equal(await t.click("allow_session"), "rejected");
    assert.equal(readFileSync(t.configFile, "utf8"), before);
    assert.deepEqual(t.widened, []);
  });

  it("an allow can't add it: Allow for sessions refuses a host a credentialed pattern covers, wildcards included", async () => {
    // The card went out before the host was classified credentialed; the tap comes after.
    const t = cardSetup("sessions:\n  internalHosts: [corp.example]\n", new Set(), {
      internalHosts: ["corp.example"],
      hostKinds: { private: ["corp.example"], multiTenant: [] },
    });
    await t.hosts.blocked({ sessionId: "s1", hosts: ["a.tok.example"], source: "Bash: curl" });
    await t.hosts.blocked({ sessionId: "s2", hosts: ["b.tok.example"], source: "Bash: curl" });
    assert.equal(t.sentCards().length, 2);
    writeFileSync(t.configFile, yaml);
    const before = readFileSync(t.configFile, "utf8");
    assert.throws(() => addInternalHost(t.configFile, "a.tok.example"), /listed as credentialed/);
    assert.throws(() => addInternalHost(t.configFile, "api.corp.example"), /listed as credentialed/);
    const latest = (id: string | undefined) =>
      t
        .cards()
        .filter((c) => c.id === id)
        .at(-1);
    const [first, second] = t.sentCards().map(latest);
    await t.click("allow_all", OWNER, first);
    await t.click("allow_session", OWNER, second);
    assert.equal(readFileSync(t.configFile, "utf8"), before);
    assert.ok(!t.hosts.hostKinds().private.includes("a.tok.example"));
    assert.deepEqual(t.hosts.sessionHosts("s2"), ["corp.example"]);
    assert.deepEqual(t.widened, []);
    assert.deepEqual(
      t.audits("network.host_allowed").map((a) => a.decision),
      ["refused_credentialed", "refused_credentialed"],
    );
    assert.equal(getHostRequest(t.db, "host_1")?.status, "denied");
  });

  it("a session allowed it before it was classified credentialed: its sandbox still leaves it out", async () => {
    const t = cardSetup(yaml, new Set(), net);
    insertHostRequest(t.db, {
      requestId: "old",
      host: "api.corp.example",
      sessionId: "s1",
      source: "Bash: curl",
      createdAt: NOW0.toISOString(),
    });
    decideHostRequest(t.db, "old", "allowed_session", OWNER, NOW0);
    assert.ok(t.hosts.sessionHosts("s1").includes("api.corp.example"));
    const f = t.hosts.floor("s1", t.hosts.sessionHosts("s1"));
    assert.deepEqual(f.allowed, ["corp.example"]);
    assert.ok(f.denied.includes("api.corp.example"));
  });
});

describe("manifest hosts", () => {
  it("default none; host patterns validated like internalHosts; the git pack declares none", () => {
    assert.deepEqual(ToolSpec.parse({ name: "fetch", ...baseTool }).hosts, []);
    assert.deepEqual(
      ToolSpec.parse({ name: "fetch", ...baseTool, hosts: ["api.vendor.example", "*.cdn.example"] }).hosts,
      ["api.vendor.example", "*.cdn.example"],
    );
    for (const bad of [["*"], ["*.com"], ["a.example", "a.example"], ["a.example:443"]])
      assert.equal(
        ToolSpec.safeParse({ name: "fetch", ...baseTool, hosts: bad }).success,
        false,
        String(bad),
      );
    const git = parseToolsYaml(readFileSync(new URL("../packs/git/tools.yaml", import.meta.url), "utf8"));
    for (const t of git.tools) assert.deepEqual(t.hosts, [], t.name);
  });

  it("the Seatbelt profile denies every network but the proxy's port", () => {
    // The base every profile starts from: `(deny default)` and only what commands need (no network).
    assert.equal(seatbeltProfile(), baseProfile().join("\n"));
    assert.match(seatbeltProfile(4321), /\(allow network-outbound \(remote ip "localhost:4321"\)\)$/);
    assert.throws(() => seatbeltProfile(0));
  });

  it("platforms: macOS sandbox-exec, Linux unshare for no-host tools only, anything else refused", async () => {
    assert.equal(platformSandbox("darwin").kind, "sandbox-exec");
    assert.equal(platformSandbox("linux").kind, "unshare");
    assert.equal(platformSandbox("win32").kind, "none");
    const l = await linuxSandbox().prepare(["git", "log"], []);
    assert.ok(!("refused" in l));
    assert.deepEqual(l.argv, ["unshare", "--user", "--map-root-user", "--net", "--", "git", "log"]);
    assert.ok("refused" in (await linuxSandbox().prepare(["curl"], ["a.example"])));
    assert.ok("refused" in (await NO_SANDBOX.prepare(["git"], [])));
  });

  it("a platform without a sandbox refuses the call, with one audit row", async () => {
    const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-hosts-")), "r", "f.sqlite"));
    const audit = new AuditLog(db);
    const tool = ToolSpec.parse({ name: "fetch", ...baseTool, hosts: ["a.example"] });
    const r = await runTool(
      tool,
      { url: "http://a.example/" },
      {
        repos: RepoRegistry.parse({}),
        secrets: new Map(),
        homes: HOMES,
        ownerPath: undefined,
        audit,
        actor: "s1",
        sandbox: NO_SANDBOX,
      },
    );
    assert.equal(r.outcome, "refused");
    assert.match(r.reason ?? "", /no network sandbox/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM audit").get() as { n: number }).n, 1);
  });
});

describe("the runner's egress proxy (no sandbox, fake upstream)", { skip: NO_LOOPBACK }, () => {
  let echo: ReturnType<typeof createNetServer>;
  let echoPort = 0;
  before(async () => {
    echo = createNetServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    echoPort = (echo.address() as { port: number }).port;
  });
  after(() => echo.close());

  const connectThrough = (port: number, target: string) =>
    new Promise<{ status: number; refused?: string; echoed?: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method: "CONNECT", path: target });
      req.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          resolve({
            status: res.statusCode ?? 0,
            ...(res.headers["x-fushi-refused"] ? { refused: String(res.headers["x-fushi-refused"]) } : {}),
          });
          socket.destroy();
          return;
        }
        socket.once("data", (d) => {
          resolve({ status: 200, echoed: d.toString() });
          socket.destroy();
        });
        socket.write("ping");
      });
      req.on("error", reject);
      req.end();
    });

  it("tunnels a declared host and refuses (and records) an undeclared one or an IP", async () => {
    const proxy = new HostProxy({
      allowed: ["*.vendor.example"],
      connect: (_h, _p) => netConnect({ host: "127.0.0.1", port: echoPort }),
    });
    const port = await proxy.start();
    try {
      assert.deepEqual(await connectThrough(port, "api.vendor.example:443"), { status: 200, echoed: "ping" });
      const no = await connectThrough(port, "evil.example:443");
      assert.equal(no.status, 403);
      assert.match(no.refused ?? "", /not declared/);
      assert.equal((await connectThrough(port, "10.0.0.1:443")).status, 403);
      assert.equal((await connectThrough(port, "vendor.example:443")).status, 403);
      assert.deepEqual(proxy.denied, ["evil.example", "10.0.0.1", "vendor.example"]);
      assert.deepEqual(proxy.reached, ["api.vendor.example"]);
    } finally {
      await proxy.close();
    }
  });
});

describe("[mac] the runner's sandbox on macOS (real sandbox-exec and curl, fake upstream)", {
  skip: NO_REAL_SANDBOX || (!existsSync("/usr/bin/curl") && "needs curl"),
}, () => {
  let upstream: Server;
  let upPort = 0;
  let db: Db;
  let audit: AuditLog;
  before(async () => {
    upstream = createHttpServer((req, res) => res.end(`hello from ${req.headers.host}`));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    upPort = (upstream.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), "fushi-runner-sb-"));
    db = openRegistry(join(dir, "r", "f.sqlite"));
    audit = new AuditLog(db);
  });
  after(() => upstream.close());

  // Every host the proxy lets through goes to the local server: nothing reaches the network.
  const sandbox = () => macSandbox({ connect: () => netConnect({ host: "127.0.0.1", port: upPort }) });
  const run = (hosts: string[], url: string, extra: string[] = []) =>
    runTool(
      ToolSpec.parse({
        name: "fetch",
        ...baseTool,
        command: ["/usr/bin/curl", "-sS", "-m", "5", ...extra, "{url}"],
        hosts,
      }),
      { url },
      {
        repos: RepoRegistry.parse({}),
        secrets: new Map(),
        homes: HOMES,
        ownerPath: undefined,
        audit,
        actor: "s1",
        sandbox: sandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: tmpdir() },
      },
    );
  const lastAudit = () =>
    JSON.parse(
      (db.prepare("SELECT refs FROM audit ORDER BY audit_id DESC LIMIT 1").get() as { refs: string }).refs,
    ) as Record<string, unknown>;

  it("reaches a declared host through the proxy", async () => {
    const r = await run(["api.vendor.example"], "http://api.vendor.example/v1");
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.text, "hello from api.vendor.example");
    assert.equal(lastAudit().sandbox, "sandbox-exec");
  });

  it("safeguards §3: a manifest tool still reaches a credentialed host through its proxy, which no sandbox reaches", async () => {
    const kinds = PersonaConfig.parse({
      sessions: { hostKinds: { private: ["corp.example"], credentialed: ["api.corp.example"] } },
    }).sessions.hostKinds;
    assert.deepEqual(hostFloor(["corp.example", "api.corp.example"], kinds).allowed, ["corp.example"]);
    const r = await run(["api.corp.example"], "http://api.corp.example/v1");
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.equal(r.text, "hello from api.corp.example");
  });

  it("blocks an undeclared host; a tool that needed it fails with a reason that names it", async () => {
    const r = await run(["api.vendor.example"], "https://evil.example/x");
    assert.equal(r.outcome, "failed");
    assert.match(r.reason ?? "", /also tried to reach evil\.example, which its manifest does not declare/);
    assert.match(r.reason ?? "", /don't retry/);
    assert.deepEqual(lastAudit().deniedHosts, ["evil.example"]);
  });

  it("a tool that still works after a blocked side call keeps its result (live: CLIs' own telemetry)", async () => {
    const told: Array<[string, readonly string[], boolean]> = [];
    const r = await runTool(
      ToolSpec.parse({
        name: "fetch",
        ...baseTool,
        command: ["/usr/bin/curl", "-sS", "-m", "5", "https://telemetry.example/t", "{url}"],
        hosts: ["api.vendor.example"],
      }),
      { url: "http://api.vendor.example/v1" },
      {
        repos: RepoRegistry.parse({}),
        secrets: new Map(),
        homes: HOMES,
        ownerPath: undefined,
        audit,
        actor: "s1",
        sandbox: sandbox(),
        baseEnv: { PATH: "/usr/bin:/bin", HOME: tmpdir() },
        blockedHosts: (tool, hosts, worked) => told.push([tool, hosts, worked]),
      },
    );
    assert.equal(r.outcome, "ok", r.reason ?? "");
    assert.match(r.text, /hello from api\.vendor\.example/);
    assert.match(r.note ?? "", /blocked telemetry\.example \(not declared; the tool still worked\)/);
    assert.deepEqual(told, [["fetch", ["telemetry.example"], true]]);
    assert.deepEqual(lastAudit().deniedHosts, ["telemetry.example"]);
  });

  it("a tool that declares no hosts reaches nothing, not even through a proxy it was never given", async () => {
    const r = await run([], "http://api.vendor.example/v1");
    assert.equal(r.outcome, "failed");
    assert.match(r.reason ?? "", /gives fetch no network: its manifest declares no hosts/);
  });

  it("a direct connection around the proxy is blocked by the profile", async () => {
    // Straight to the local server's port: only the proxy's port is open.
    const r = await run(["api.vendor.example"], `http://127.0.0.1:${upPort}/`, ["--noproxy", "*"]);
    assert.equal(r.outcome, "failed");
    assert.doesNotMatch(r.text, /hello/);
  });
});
