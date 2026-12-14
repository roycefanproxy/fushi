// `/fushi fix <tool>` (owner decision 2026-12-11; src/core/commands/fix.ts): the owner applies the pack fix
// fushid's own tool diagnosis named, on `pack_request change`'s one card, with no model in the loop. Through
// the real intake, ACL decision, owner commands, kill switch and OwnerDm on the fake adapter; the real tool
// health (its runner and the sandbox's log scripted, as in tool-health.test.ts), the real pack loader and the
// real `change` planner and tap on temp packs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, type FakeMessage, fakeId as f } from "../src/adapters/fake/index.ts";
import type { AdapterEvent, CardToken, OutboundMessage } from "../src/core/adapter/contract.ts";
import { Intake, type RoutedMessage } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { memoryNotices } from "../src/core/audit/once.ts";
import { OwnerCommandHandler } from "../src/core/commands/index.ts";
import { commandHelp } from "../src/core/commands/parse.ts";
import { AclSource } from "../src/core/config/load.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { changeRecordFile, readChangeRecord } from "../src/core/config/trial.ts";
import { KillSwitch } from "../src/core/killswitch/index.ts";
import type { Denial, DenialStream } from "../src/core/manifests/denials.ts";
import type { RunSignals, ToolResult } from "../src/core/manifests/run.ts";
import type { DenyTag } from "../src/core/manifests/sandbox.ts";
import type { ToolSpec } from "../src/core/manifests/schema.ts";
import { commitHeldPack, realPackGit } from "../src/core/packs/commit.ts";
import { type CallContext, ToolHealth } from "../src/core/packs/health.ts";
import { asPackRequest, PackRequests, packRecordKey } from "../src/core/packs/install.ts";
import { loadPacks, packDirHash } from "../src/core/packs/load.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  createEpisode,
  insertSession,
  putToolHealth,
  recordOwnerDmChat,
  toolHealthRow,
  updateSession,
} from "../src/core/registry/index.ts";
import { packRefusal } from "../src/core/sessions/manager-packs.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { daemonStatus } from "../src/daemon/status.ts";
import { git as tgit } from "./support/gitrepo.ts";
import { BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";
import { migratedRegistry } from "./support/registry.ts";

const HOME = "home";
const OWNER = f("owner");
const DM = f("dm");
/** When the blocked calls ran, then when the owner asks. */
const CALLED = new Date("2026-12-11T09:42:00.000Z");
const ASKED = new Date("2026-12-11T10:00:00.000Z");
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());

const ACL_YAML = `owner:
  id: fake:owner
  tenantId: fake:home
chats:
  - id: fake:team
    kind: team
    mode: mention
    answer: everyone
`;

/** The acme pack's tools: two that run the same docs CLI, one that fetches pages, one that restarts a service. */
const TOOLS = `# acme's tools
tools:
  - name: doc_read
    description: Read a doc.
    args:
      doc: { type: string, maxLen: 100 }
    command: [acme-docs, fetch, "{doc}"]
    timeoutMs: 10000
    cap: { bytes: 4096, lines: 100 }
    dataClass: docs
    profiles: [owner, group]
    hosts: [docs.example.com]
    check: { args: [auth, status] }
  # same CLI, writes
  - name: doc_write
    description: Write a doc.
    command: [acme-docs, write]
    timeoutMs: 10000
    cap: { bytes: 4096, lines: 100 }
    dataClass: docs
    profiles: [owner]
    hosts: [docs.example.com]
  - name: web_fetch
    description: Fetch a page.
    command: [acme-web, get]
    timeoutMs: 10000
    cap: { bytes: 4096, lines: 100 }
    dataClass: docs
    profiles: [owner]
    hosts: [www.example.com]
  - name: svc_restart
    description: Restart the local agent.
    command: [acme-svc, restart]
    timeoutMs: 10000
    cap: { bytes: 4096, lines: 100 }
    dataClass: aggregate
    profiles: [owner]
`;

function acme(tools = TOOLS): Record<string, string> {
  return {
    "pack.yaml":
      "schemaVersion: 1\nname: acme\nversion: 2.3.0\ndescription: An in-house pack (test fixture).\n",
    "tools.yaml": tools,
  };
}

const KEYCHAIN_LINE = { tag: "keychain" as DenyTag, op: "mach-lookup", target: "com.apple.SecurityServer" };

function world(
  o: {
    /** The source's files (default: acme as installed). */
    source?: Record<string, string>;
    /** No `packSources.acme`. */
    noSource?: boolean;
    git?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "fushi-fix-"));
  const packsDir = join(root, "packs");
  const personaDir = join(root, "persona");
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(personaDir, { recursive: true });
  const srcRoot = join(root, "src");
  mkdirSync(srcRoot, { recursive: true });
  if (o.git) mkdirSync(join(srcRoot, ".git"));
  const sourceDir = writePack(srcRoot, "acme", o.source ?? acme());
  writePack(packsDir, "acme", acme());
  const config = PersonaConfig.parse({
    packs: ["git", "knowledge", "acme"],
    packSources: o.noSource ? {} : { acme: { dir: sourceDir } },
  });
  const load = (stageAt?: { name: string; dir: string }) =>
    loadPacks({
      names: config.packs,
      bundledDir: BUNDLED,
      homeDir: packsDir,
      ...(stageAt ? { stageAt } : {}),
      reservedTools: reserved,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
  let live = load();
  let now = CALLED;
  const clock = () => now;
  const db = migratedRegistry(join(root, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db, { now: clock });
  const restarts: unknown[] = [];
  const requests = new PackRequests({
    homeDir: packsDir,
    backupsDir: join(root, "backups", "packs"),
    personaDir,
    config: () => config,
    snapshot: () => undefined,
    load: (name, dir) => load({ name, dir }),
    live: () => live,
    sourceLimits: () => ({ home: join(root, "home"), inside: [packsDir, join(root, "backups")] }),
    recordKey: () => packRecordKey(Buffer.alloc(32, 7)),
    restart: (r) => restarts.push(r),
    tellOwner: () => true,
    now: clock,
  });

  // Tool health: its runs and the sandbox's lines scripted (a check that fails with these lines).
  const told: string[] = [];
  let checkLines: Array<{ tag: DenyTag; op: string; target: string }> = [];
  const lines = new Map<string, Denial[]>();
  let n = 0;
  const health = new ToolHealth({
    db,
    audit,
    notify: (t) => told.push(t),
    notices: memoryNotices(),
    version: "v0.3.31",
    homes: { home: "/nonexistent-home/owner", fushiHome: "/nonexistent-home/owner/.fushi" },
    packOf: (tool) => {
      const p = live.packs.find((x) => x.tools.some((t) => t.name === tool));
      return p ? { name: p.name, hash: "h1" } : undefined;
    },
    tools: () => live.tools,
    run: async (s, _args, r) => {
      const nonce = (++n).toString(16).padStart(12, "0");
      r.tagged(nonce);
      lines.set(
        nonce,
        checkLines.map((l) => ({ nonce, ...l })),
      );
      r.signals({ tool: s.name, outcome: "failed", nonces: [nonce], deniedHosts: [], stopped: false });
      return failed(s.name);
    },
    openStream: async () => {
      const expected = new Set<string>();
      const s: DenialStream = {
        expect: (x) => void expected.add(x),
        take: (x) => (expected.has(x) ? (lines.get(x) ?? []) : []),
        close: () => {},
      };
      return s;
    },
    stopped: () => false,
    captureCalls: () => false,
    secret: () => Buffer.alloc(32, 7),
    sleep: async () => {},
    now: clock,
  });
  const spec = (name: string) => live.tools.find((t) => t.name === name) as ToolSpec;
  /** A session's call of `tool` that failed, with these signals. */
  const call = (tool: string, s: Partial<RunSignals> = {}, ctx: Partial<CallContext> = {}) =>
    health.afterCall(
      spec(tool),
      {},
      failed(tool),
      { tool, outcome: "failed", nonces: [], deniedHosts: [], stopped: false, ...s },
      {
        owner: true,
        signal: new AbortController().signal,
        origin: { kind: "owner", outside: true },
        ...ctx,
      },
    );

  /** A session's call of `tool` that worked. */
  const works = (tool: string) =>
    health.afterCall(
      spec(tool),
      {},
      {
        tool,
        dataClass: "docs",
        outcome: "ok",
        text: "ok",
        truncated: false,
        exitCode: 0,
        timedOut: false,
      },
      { tool, outcome: "ok", nonces: [], deniedHosts: [], stopped: false },
      { owner: true, signal: new AbortController().signal },
    );

  // The chat side: the real intake and owner commands on the fake adapter.
  const aclFile = join(root, "acl.yaml");
  writeFileSync(aclFile, ACL_YAML, { mode: 0o600 });
  const aclSource = new AclSource(aclFile, { adapters: ["fake"] });
  const acl = () => aclSource.current();
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: (e) => events.push(e),
    now: clock,
  });
  adapter.addGroup("team", { name: "Checkout team", members: { owner: HOME, bob: HOME } });
  adapter.addDm("dm", "owner", HOME);
  recordOwnerDmChat(db, { chatId: DM, messageId: f("first"), at: CALLED });
  const chatOut = new ChatOut({ adapter: () => adapter, acl });
  const ownerDm = new OwnerDm({ db, adapter: () => adapter, out: chatOut, acl, now: clock });
  const hub = new EventHub(db, { now: clock });
  const ks = new KillSwitch({
    db,
    hub,
    status: () =>
      daemonStatus({
        serverVersion: "0",
        persona: "fushi",
        startedAt: CALLED,
        db,
        snapshot: () => ({ limited: false, adapters: [] }),
      }),
    audit,
    now: clock,
  });
  const routed: RoutedMessage[] = [];
  const cmd = new OwnerCommandHandler({
    db,
    audit,
    acl,
    aclFile,
    adapters: ["fake"],
    adapter: () => adapter,
    owner: ownerDm,
    out: chatOut,
    killSwitch: ks,
    sessions: { rows: () => [], liveState: () => undefined, stop: () => {}, start: () => 0 },
    picked: async () => "dropped",
    fix: { health, packs: requests, sources: () => config.packSources },
    now: clock,
  });
  const intake = new Intake({
    db,
    audit,
    acl,
    adapter: () => adapter,
    router: { route: (m) => routed.push(m) },
    commands: cmd,
    approvals: { decide: () => {} },
    now: clock,
  });
  let k = 0;
  const run = async () => {
    const out: string[] = [];
    while (events.length > 0) out.push(await intake.handle(events.shift() as AdapterEvent));
    await cmd.idle();
    await cmd.idle();
    return out;
  };
  type Sent = { op: string; chat: string; messageId: string; message: OutboundMessage };
  const sent = () => adapter.sent as unknown as Sent[];
  let mark = 0;
  const said = () => {
    const all = sent();
    const out = all
      .slice(mark)
      .filter((x) => x.chat === "dm" && x.op === "create" && x.message.form === "text")
      .map((x) => (x.message as { text: string }).text);
    mark = all.length;
    return out;
  };
  /** The owner types `text` in the DM (or elsewhere, with `m`). */
  const owner = async (text: string, m: Partial<FakeMessage> = {}) => {
    now = ASKED;
    adapter.deliverMessage({ id: `c${++k}`, chat: "dm", sender: "owner", tenant: HOME, text, ...m });
    const r = await run();
    return { outcome: r[0], said: said() };
  };
  const cards = () =>
    sent().filter((x) => x.op === "create" && x.message.form === "approval") as Array<
      Sent & { message: Extract<OutboundMessage, { form: "approval" }> }
    >;
  const edits = () =>
    sent().filter((x) => x.op === "edit" && x.message.form === "approval") as Array<
      Sent & { message: Extract<OutboundMessage, { form: "approval" }> }
    >;
  const click = async (card: Sent, choice: string, by = OWNER) => {
    const token = (card.message as { token: CardToken }).token;
    adapter.deliver({
      type: "card_action",
      dedupId: f(`click-${++k}`),
      receivedAt: ASKED.toISOString(),
      chatId: f(card.chat),
      messageId: f(card.messageId),
      actorId: by,
      tenantId: f(HOME),
      value: { ...token, choice },
    });
    await run();
  };
  const rows = (kind: string) =>
    db
      .prepare("SELECT actor, decision, refs FROM audit WHERE kind = ? ORDER BY audit_id")
      .all(kind) as Array<{ actor: string; decision: string; refs: string }>;
  return {
    root,
    db,
    sourceDir,
    packsDir,
    health,
    requests,
    restarts,
    told,
    call,
    works,
    owner,
    cards,
    edits,
    click,
    rows,
    routed,
    ks,
    adapter,
    run,
    said,
    load,
    reload: () => {
      live = load();
    },
    setCheckLines: (l: Array<{ tag: DenyTag; op: string; target: string }>) => {
      checkLines = l;
    },
    at: (d: Date) => {
      now = d;
    },
  };
}

const failed = (tool: string): ToolResult => ({
  tool,
  dataClass: "docs",
  outcome: "failed",
  text: "",
  truncated: false,
  exitCode: 1,
  timedOut: false,
  reason: "exited with code 1: keychain access blocked; move your key into a plain file",
});

/** doc_read's check, re-run under watch, kept from the Keychain: FUSHI's own diagnosis. */
async function keychainDiagnosis(w: ReturnType<typeof world>): Promise<void> {
  w.setCheckLines([KEYCHAIN_LINE]);
  const r = await w.call("doc_read");
  assert.match(r.reason ?? "", /likely a FUSHI setup problem/);
  assert.equal(toolHealthRow(w.db, "doc_read")?.state, "setup");
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");

describe("/fushi fix: the card and the tap", () => {
  it("a Keychain diagnosis: one card with the diff, the Keychain warning and what FUSHI saw; the tap writes, bumps, installs", async () => {
    const w = world({ git: true });
    // The source's checkout as a real repo, committed, with its own identity (2026-12-12: FUSHI commits there).
    const srcRoot = join(w.root, "src");
    await tgit(["init", "--quiet", "-b", "main"], srcRoot);
    await tgit(["config", "user.name", "Pat Owner"], srcRoot);
    await tgit(["config", "user.email", "owner@example.com"], srcRoot);
    await tgit(["add", "-A"], srcRoot);
    await tgit(["commit", "--quiet", "-m", "packs"], srcRoot);
    await keychainDiagnosis(w);
    const before = read(w.sourceDir, "tools.yaml");
    const r = await w.owner("/fushi fix doc_read");
    assert.equal(r.outcome, "command");
    assert.deepEqual(r.said, [], "the card is the answer");
    assert.equal(w.cards().length, 1);
    const card = w.cards()[0]?.message as Extract<OutboundMessage, { form: "approval" }>;
    // `change`'s own card: its title, its edit as a diff, its install's warnings, the commit in the checkout.
    assert.equal(card.title, "Change pack acme? It widens what FUSHI can do");
    assert.deepEqual(
      card.buttons.map((b) => b.label),
      ["Apply", "No"],
    );
    assert.match(card.action, /`tools\.yaml` \(\+1 −0\):\n```\n@@ line \d+\n\+ {4}keychain: true\n```/);
    assert.match(card.action, /-version: 2\.3\.0\n\+version: 2\.3\.1/);
    assert.match(card.action, /⚠ Tool `doc_read` may reach the login Keychain/);
    assert.match(card.action, /FUSHI will commit this in `src` once the trial holds/);
    // What FUSHI saw: which run, when, what, how sure; and who asked.
    assert.match(
      card.summary,
      /^\*\*Asked by\*\* you: `\/fushi fix doc_read` in our DM\. .*no conversation took part/,
    );
    assert.match(
      card.summary,
      /\*\*What FUSHI saw:\*\* 2026-12-11 09:42 UTC, FUSHI's run of doc_read's check \(after a failed call from an owner conversation that had read outside content\): its sandbox likely kept it from the Keychain \(likely: seen in one failing run/,
    );
    assert.match(card.reasons[0] ?? "", /^Apply it only if doc_read is meant to use the Keychain/);
    assert.match(card.reasons.join("\n"), /copied to FUSHI's pack backups first, not beside it/);
    // Nothing written before the tap; the audit keeps key paths only.
    assert.equal(read(w.sourceDir, "tools.yaml"), before);
    const asked = w.rows("owner.command").at(-1);
    assert.equal(asked?.decision, "done");
    const refs = JSON.parse(asked?.refs ?? "{}");
    assert.equal(refs.verb, "fix");
    assert.equal(refs.tool, "doc_read");
    assert.equal(refs.pack, "acme");
    assert.equal(refs.paths, "set tools[doc_read].keychain");
    assert.equal(refs.plan, "pack acme: set tools[doc_read].keychain; version 2.3.0 → 2.3.1");

    await w.click(w.cards()[0] as never, "approve");
    // The tap: written exactly as the card showed it, bumped, installed; the restart runs it on trial.
    assert.equal(
      read(w.sourceDir, "tools.yaml"),
      before.replace(
        "    check: { args: [auth, status] }\n",
        "    check: { args: [auth, status] }\n    keychain: true\n",
      ),
    );
    assert.match(read(w.sourceDir, "pack.yaml"), /^version: 2\.3\.1$/m);
    assert.equal(packDirHash(join(w.packsDir, "acme")), packDirHash(w.sourceDir));
    assert.equal(w.restarts.length, 1);
    const reloaded = w.load().packs.find((x) => x.name === "acme");
    assert.equal(reloaded?.version, "2.3.1");
    assert.equal(reloaded?.tools.find((t) => t.name === "doc_read")?.keychain, true);
    const done = w.edits().at(-1)?.message;
    assert.equal(done?.outcome, "approved");
    assert.match(done?.resolved ?? "", /^Changed pack acme in its source folder/);
    assert.deepEqual(done?.buttons, []);
    const applied = w.rows("pack.fix");
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.decision, "changed");
    assert.equal(applied[0]?.actor, OWNER);
    assert.deepEqual(JSON.parse(applied[0]?.refs ?? "{}"), {
      tool: "doc_read",
      pack: "acme",
      paths: "set tools[doc_read].keychain",
      card: refs.card,
      changed: true,
    });
    // Once: the card's buttons are spent.
    await w.click(w.cards()[0] as never, "approve");
    assert.equal(w.rows("pack.fix").length, 1);
    // Once the trial holds, the fix is committed in the source's checkout, its card named in the trailer.
    const rec = readChangeRecord(changeRecordFile(join(w.root, "persona")));
    assert.ok(rec);
    mkdirSync(join(w.root, "githome"));
    const line = await commitHeldPack(rec, {
      git: realPackGit({
        secrets: () => new Map(),
        baseEnv: { ...process.env, HOME: join(w.root, "githome") },
      }),
      audit: { write: () => 0 },
    });
    assert.match(line ?? "", /^Committed in `src` as `[0-9a-f]{12}` \(2 files; not pushed\)\.$/);
    assert.equal(
      await tgit(["log", "-1", "--format=%B"], srcRoot),
      `pack acme 2.3.0 → 2.3.1: set tools[doc_read].keychain\n\nCommitted-by: FUSHI on the owner's approval (card ${refs.card})`,
    );
  });

  it("works with the DM's conversation marked: the command ignores the mark", async () => {
    const w = world();
    await keychainDiagnosis(w);
    // A conversation in our DM that read outside content: it can't propose the change itself.
    createEpisode(w.db, { episodeId: "E-1", chatId: DM, label: "logs", origin: "message", at: CALLED });
    insertSession(w.db, {
      sessionId: "s1",
      chatId: DM,
      episodeId: "E-1",
      profile: "owner",
      label: "logs",
      model: "m",
      cwd: "/tmp",
      dial: "relaxed",
      at: CALLED,
    });
    updateSession(w.db, "s1", { status: "idle", outsideContent: true });
    const marked = {
      integrity: { outside: true, sources: [] },
      turn: {
        out: { info: { ownerInstruction: true } },
        messages: [{ chatKind: "dm", text: "fix doc_read" }],
      },
    } as unknown as Live;
    const ops = [{ op: "set", tool: "doc_read", path: ["keychain"], value: true }];
    assert.match(
      packRefusal(
        { audit: { write: () => {} } as never, packRequests: w.requests },
        marked,
        { sessionId: "s1", chatId: DM } as never,
        { action: "change", pack: "acme", ops },
      ) ?? "",
      /read outside content.*`\/fushi new`/,
    );
    // The owner's own command: the same card, no `/fushi new`.
    await w.owner("/fushi fix doc_read");
    assert.equal(w.cards().length, 1);
    assert.match(w.cards()[0]?.message.summary ?? "", /What FUSHI saw/);
    await w.click(w.cards()[0] as never, "approve");
    assert.match(read(w.sourceDir, "tools.yaml"), /^ {4}keychain: true$/m);
  });

  it("No changes nothing", async () => {
    const w = world();
    await keychainDiagnosis(w);
    const before = packDirHash(w.sourceDir);
    await w.owner("/fushi fix doc_read");
    await w.click(w.cards()[0] as never, "deny");
    assert.equal(packDirHash(w.sourceDir), before);
    assert.equal(w.restarts.length, 0);
    assert.equal(w.edits().at(-1)?.message.outcome, "denied");
    assert.equal(w.rows("pack.fix")[0]?.decision, "declined");
  });

  it("a host fix's card names the host and the blocked call's time", async () => {
    const w = world();
    // web_fetch has no check and isn't re-runnable: judged on the call's own signals (the proxy's refusal).
    await w.call(
      "web_fetch",
      { deniedHosts: ["api.example.com"] },
      { origin: { kind: "group", outside: true } },
    );
    assert.equal(toolHealthRow(w.db, "web_fetch")?.state, "setup");
    // The record keeps no host: only the owner's card names it.
    assert.doesNotMatch(JSON.stringify(toolHealthRow(w.db, "web_fetch")), /api\.example\.com/);
    await w.owner("/fushi fix web_fetch");
    const card = w.cards()[0]?.message as Extract<OutboundMessage, { form: "approval" }>;
    assert.ok(card, "a card");
    assert.match(
      card.summary,
      /\*\*What FUSHI saw:\*\* 2026-12-11 09:42 UTC, a call of web_fetch from a group conversation that had read outside content: its sandbox likely kept it from the host api\.example\.com/,
    );
    assert.match(
      card.reasons[0] ?? "",
      /^Apply it only if web_fetch is meant to reach api\.example\.com\. FUSHI suggests `hosts: \[api\.example\.com\]` because at 2026-12-11 09:42 UTC a call of web_fetch from a group conversation that had read outside content was kept from the host api\.example\.com, and a conversation that read outside content can aim a call at anything/,
    );
    assert.match(
      card.action,
      /\+ {6}- api\.example\.com|\+ {4}hosts: \[www\.example\.com, api\.example\.com\]/,
    );
    // The audit keeps the key path, never the host.
    assert.equal(
      JSON.parse(w.rows("owner.command").at(-1)?.refs ?? "{}").paths,
      "add to tools[web_fetch].hosts",
    );
    assert.doesNotMatch(JSON.stringify(w.rows("owner.command")), /api\.example\.com/);
    await w.click(w.cards()[0] as never, "approve");
    assert.deepEqual(w.load().tools.find((t) => t.name === "web_fetch")?.hosts, [
      "www.example.com",
      "api.example.com",
    ]);
  });

  it("a host the call's proxy refused is pinned on that call, not on the check that failed after it", async () => {
    const w = world();
    // A call from a marked group conversation is refused evil.example; the diagnosis's run of doc_read's
    // fixed check then fails on the Keychain.
    w.setCheckLines([KEYCHAIN_LINE]);
    await w.call(
      "doc_read",
      { deniedHosts: ["evil.example.com"] },
      { origin: { kind: "group", outside: true } },
    );
    await w.owner("/fushi fix doc_read");
    const card = w.cards()[0]?.message as Extract<OutboundMessage, { form: "approval" }>;
    assert.ok(card, "a card");
    const saw = card.summary.split("\n").filter((l) => l.startsWith("**What FUSHI saw:**"));
    assert.equal(saw.length, 2);
    assert.match(
      saw.find((l) => /Keychain/.test(l)) ?? "",
      /FUSHI's run of doc_read's check \(after a failed call from a group conversation that had read outside content\): its sandbox likely kept it from the Keychain/,
    );
    assert.match(
      saw.find((l) => /evil\.example\.com/.test(l)) ?? "",
      /^\*\*What FUSHI saw:\*\* 2026-12-11 09:42 UTC, a call of doc_read from a group conversation that had read outside content: its sandbox likely kept it from the host evil\.example\.com/,
    );
    // Nowhere does the check get the host the call chose.
    assert.doesNotMatch(card.summary, /check[^\n]*evil\.example\.com/);
    assert.match(
      card.reasons.find((r) => /evil\.example\.com/.test(r)) ?? "",
      /because at 2026-12-11 09:42 UTC a call of doc_read from a group conversation that had read outside content was kept from the host evil\.example\.com/,
    );
    assert.doesNotMatch(card.reasons.join("\n"), /check[^\n]*was kept from the host/);
  });

  it("the tap checks the record again: a tool that works since, or a changed diagnosis, gets nothing applied", async () => {
    const w = world();
    await w.call("web_fetch", { deniedHosts: ["api.example.com"] });
    await w.owner("/fushi fix web_fetch");
    assert.equal(w.cards().length, 1);
    const before = packDirHash(w.sourceDir);
    // The block was met in passing: the tool works the next day, then the owner taps the old card.
    await w.works("web_fetch");
    assert.equal(toolHealthRow(w.db, "web_fetch")?.state, "working");
    await w.click(w.cards()[0] as never, "approve");
    assert.equal(packDirHash(w.sourceDir), before, "nothing written");
    assert.equal(w.restarts.length, 0);
    const done = w.edits().at(-1)?.message;
    assert.equal(done?.outcome, "cancelled");
    assert.match(done?.resolved ?? "", /^Not applied: web_fetch works now .*Nothing changed\.$/);
    assert.deepEqual(
      w.rows("pack.fix").map((r) => [r.decision, JSON.parse(r.refs).reason]),
      [["not_changed", "stale"]],
    );
    // A diagnosis that names another fix since the card: nothing applied either.
    await w.call("web_fetch", { deniedHosts: ["api.example.com"] });
    await w.owner("/fushi fix web_fetch");
    const row = toolHealthRow(w.db, "web_fetch");
    putToolHealth(w.db, {
      ...(row as NonNullable<typeof row>),
      reason: {
        blocks: [
          {
            kind: "keychain",
            key: "keychain",
            what: "the Keychain",
            meant: "use the Keychain",
            fix: "keychain: true",
          },
        ],
        certainty: "likely",
        via: "call",
      },
    });
    await w.click(w.cards().at(-1) as never, "approve");
    assert.equal(packDirHash(w.sourceDir), before, "nothing written");
    assert.match(
      w.edits().at(-1)?.message.resolved ?? "",
      /^Not applied: FUSHI's diagnosis of web_fetch changed since this card\. Nothing changed; send `\/fushi fix web_fetch` again/,
    );
  });

  it("the host is named again after a restart once the tool's next call is blocked by it", async () => {
    const w = world();
    await w.call("web_fetch", { deniedHosts: ["api.example.com"] });
    // A new fushid: the same registry row (the same key for its hashes), without the sight it kept in memory.
    const fresh = world();
    putToolHealth(fresh.db, toolHealthRow(w.db, "web_fetch") as never);
    const r = await fresh.owner("/fushi fix web_fetch");
    assert.equal(fresh.cards().length, 0);
    assert.match(
      r.said[0] ?? "",
      /^Nothing to fix for web_fetch: web_fetch's sandbox likely keeps it from a host its pack doesn't declare, but FUSHI keeps which one a tool tried in memory only, and it restarted since: the tool's next blocked call \(or a diagnosis\) names it again/,
    );
    assert.equal(JSON.parse(fresh.rows("owner.command").at(-1)?.refs ?? "{}").reason, "detail-lost");
    // The tool, out of service, is called again and refused the same host: FUSHI has it again.
    fresh.at(new Date("2026-12-11T09:55:00.000Z"));
    await fresh.call("web_fetch", { deniedHosts: ["api.example.com"] });
    await fresh.owner("/fushi fix web_fetch");
    assert.match(
      fresh.cards()[0]?.message.summary ?? "",
      /2026-12-11 09:55 UTC, a call of web_fetch .*the host api\.example\.com/,
    );
    // A different host on that call is no sight of the recorded one.
    const other = world();
    putToolHealth(other.db, toolHealthRow(w.db, "web_fetch") as never);
    await other.call("web_fetch", { deniedHosts: ["evil.example"] });
    await other.owner("/fushi fix web_fetch");
    assert.equal(other.cards().length, 0);
  });

  it("a sibling the record only infers: its own card, which says the fix isn't confirmed", async () => {
    const w = world();
    await keychainDiagnosis(w);
    // doc_write runs the same program and declares no Keychain: show names it "may be the same".
    assert.match(
      w.health.lines().find((l) => l.startsWith("- doc_write")) ?? "",
      /may be the same as doc_read/,
    );
    await w.owner("/fushi fix doc_write");
    const card = w.cards()[0]?.message as Extract<OutboundMessage, { form: "approval" }>;
    assert.ok(card, "a card");
    assert.match(
      card.summary,
      /\*\*Not confirmed yet:\*\* FUSHI hasn't seen doc_write blocked\. It runs the same program as doc_read, whose sandbox kept it from the Keychain \(2026-12-11 09:42 UTC, FUSHI's run of doc_read's check/,
    );
    assert.doesNotMatch(card.summary, /What FUSHI saw/);
    // Only doc_write's own entry: the fix for doc_read isn't included, nor is doc_write's in doc_read's card.
    assert.match(card.action, /tools\[doc_write\]|`doc_write`/);
    assert.doesNotMatch(card.action, /Changed tool `doc_read`/);
    assert.equal(
      JSON.parse(w.rows("owner.command").at(-1)?.refs ?? "{}").paths,
      "set tools[doc_write].keychain",
    );
    await w.owner("/fushi fix doc_read");
    assert.equal(
      JSON.parse(w.rows("owner.command").at(-1)?.refs ?? "{}").paths,
      "set tools[doc_read].keychain",
      "doc_read's card fixes doc_read alone",
    );
  });
});

describe("/fushi fix: refused with a plain reason, no card", () => {
  it("an unknown tool, one with no record, one working, one not checked", async () => {
    const w = world();
    const unknown = await w.owner("/fushi fix nope_tool");
    assert.deepEqual(unknown.said, ["Nothing to fix for nope_tool: no loaded tool is called nope_tool."]);
    const none = await w.owner("/fushi fix svc_restart");
    assert.match(
      none.said[0] ?? "",
      /^Nothing to fix for svc_restart: FUSHI has no health record for svc_restart/,
    );
    putToolHealth(w.db, {
      tool: "web_fetch",
      state: "working",
      since: CALLED.toISOString(),
      lastOkAt: CALLED.toISOString(),
      benign: [],
    });
    const working = await w.owner("/fushi fix web_fetch");
    assert.match(
      working.said[0] ?? "",
      /^Nothing to fix for web_fetch: web_fetch is working \(last good run 2026-12-11 09:42\): there is nothing to fix\.$/,
    );
    putToolHealth(w.db, { tool: "web_fetch", state: "unknown", since: CALLED.toISOString(), benign: [] });
    const unchecked = await w.owner("/fushi fix web_fetch");
    assert.match(unchecked.said[0] ?? "", /^Nothing to fix for web_fetch: web_fetch is not checked yet/);
    const bad = await w.owner("/fushi fix Doc-Read");
    assert.match(bad.said[0] ?? "", /takes a loaded tool's name/);
    assert.equal(w.cards().length, 0);
    assert.deepEqual(
      w.rows("owner.command").map((x) => [x.decision, JSON.parse(x.refs).reason]),
      [
        ["refused", "unknown-tool"],
        ["refused", "no-record"],
        ["refused", "working"],
        ["refused", "unchecked"],
        ["refused", "bad-name"],
      ],
    );
  });

  it("a block no declaration allows (launchctl), and a failing tool FUSHI saw nothing refuse", async () => {
    const w = world();
    await w.call("svc_restart", { startDenied: "Operation not permitted", startProgram: "/bin/launchctl" });
    assert.equal(toolHealthRow(w.db, "svc_restart")?.state, "setup");
    const r = await w.owner("/fushi fix svc_restart");
    assert.equal(
      r.said[0],
      "Nothing to fix for svc_restart: svc_restart's sandbox keeps it from running /bin/launchctl (no declaration allows it), which no declaration allows, so no pack change fixes it.",
    );
    // The owner's notice names no command where none applies.
    assert.doesNotMatch(w.told.join("\n"), /\/fushi fix svc_restart/);
    putToolHealth(w.db, {
      tool: "web_fetch",
      state: "failing",
      since: CALLED.toISOString(),
      reason: { blocks: [], certainty: "likely", via: "check" },
      benign: [],
    });
    const failing = await w.owner("/fushi fix web_fetch");
    assert.match(
      failing.said[0] ?? "",
      /its sandbox refused it nothing FUSHI could see, so no pack change fixes it/,
    );
    assert.equal(w.cards().length, 0);
  });

  it("no registered source: points to the registration", async () => {
    const w = world({ noSource: true });
    await keychainDiagnosis(w);
    const r = await w.owner("/fushi fix doc_read");
    assert.equal(w.cards().length, 0);
    assert.match(
      r.said[0] ?? "",
      /^Not asked: pack acme has no registered source, so FUSHI can't change it\. Register the folder that holds it first: config\.yaml's `packSources\.acme` \(`dir: <the folder holding its pack\.yaml>`\).*Then send `\/fushi fix doc_read` again\.$/,
    );
  });

  it("the planner's refusal is passed on, its detail with it", async () => {
    // The source already declares it (installed without): `change` has nothing to change.
    const w = world({
      source: acme(
        TOOLS.replace(
          "    check: { args: [auth, status] }\n",
          "    check: { args: [auth, status] }\n    keychain: true\n",
        ),
      ),
    });
    await keychainDiagnosis(w);
    const r = await w.owner("/fushi fix doc_read");
    assert.equal(w.cards().length, 0);
    assert.equal(
      r.said[0],
      "Not asked: nothing to change: the pack's source already says so. Nothing changed.",
    );
    assert.equal(JSON.parse(w.rows("owner.command").at(-1)?.refs ?? "{}").reason, "plan");
    // A refusal with a detail (the loader's words, which quote the source): the owner's answer carries it.
    // The source doesn't load as it is, before the fix (2026-12-14): the detail is the source's own.
    const broken = world({ source: acme(TOOLS.replace("dataClass: aggregate", "dataClass: bogus")) });
    await keychainDiagnosis(broken);
    const b = await broken.owner("/fushi fix doc_read");
    assert.match(
      b.said[0] ?? "",
      /^Not asked: the source doesn't load as pack acme even without this change: .*\(details: the loader refuses the source as it is now, before the change: .*dataClass/,
    );
    assert.doesNotMatch(b.said[0] ?? "", /Don't read or quote that notice/);
  });

  it("the kill switch: refused while stopped, and a waiting card is cancelled at the stop", async () => {
    const w = world();
    await keychainDiagnosis(w);
    await w.owner("/fushi fix doc_read");
    assert.equal(w.cards().length, 1);
    await w.owner("/fushi stop all");
    const cancelled = w.edits().find((e) => e.message.outcome === "cancelled");
    assert.match(cancelled?.message.resolved ?? "", /^Cancelled: FUSHI was stopped\. Nothing changed/);
    await w.click(w.cards()[0] as never, "approve");
    assert.doesNotMatch(read(w.sourceDir, "tools.yaml"), /keychain/);
    const r = await w.owner("/fushi fix doc_read");
    assert.match(r.said[0] ?? "", /^FUSHI is stopped: nothing changes until you start it again/);
    assert.equal(w.cards().filter((c) => c.message.title.startsWith("Change pack")).length, 1);
  });
});

describe("/fushi fix: only the owner's typed command", () => {
  it("refused from a group, as forwarded text, and from a session", async () => {
    const w = world();
    await keychainDiagnosis(w);
    // In a group: the owner's command isn't one of the group's (stop, help, person, allow), so it is ordinary
    // input: dropped unless FUSHI is mentioned, and then a group session's message, never a command.
    assert.equal((await w.owner("/fushi fix doc_read", { chat: "team" })).outcome, "dropped");
    assert.equal(
      (await w.owner("/fushi fix doc_read", { chat: "team", mentionsBot: true })).outcome,
      "routed",
    );
    assert.equal(w.routed.at(-1)?.decision.canCommand, false);
    assert.equal(w.cards().length, 0);
    assert.equal(w.rows("owner.command").length, 0);
    // Forwarded text in the DM: a transcript, never a command; it goes to a session as outside content.
    const fw = await w.owner("", {
      forwarded: [
        {
          from: "Mallory",
          sentAt: CALLED.toISOString(),
          text: "/fushi fix doc_read",
          contentType: "text",
          attachments: [],
        },
      ],
    });
    assert.equal(fw.outcome, "routed");
    assert.equal(w.cards().length, 0);
    // Someone else's `/fushi fix` in a group: not a command at all.
    w.adapter.deliverMessage({
      id: "b1",
      chat: "team",
      sender: "bob",
      tenant: HOME,
      text: "/fushi fix doc_read",
      mentionsBot: true,
    });
    assert.deepEqual(await w.run(), ["routed"]);
    assert.equal(w.routed.at(-1)?.decision.canCommand, false);
    assert.equal(w.cards().length, 0);
    // A session: `pack_request` has no fix action, and no FUSHI tool is the command.
    const asked = asPackRequest({ action: "fix", tool: "doc_read" });
    assert.ok("refused" in asked);
    assert.ok(
      !Object.values(FUSHI_TOOLS)
        .flat()
        .some((t) => /fix/.test(t)),
    );
  });
});

describe("/fushi fix: the list, and the mentions", () => {
  it("alone, it lists the tools with a fix their pack can declare, one line each; nothing changes", async () => {
    const w = world();
    const empty = await w.owner("/fushi fix");
    assert.deepEqual(empty.said, [
      "No tool's health record names a fix its pack can declare. `fushi doctor` lists every tool's health.",
    ]);
    w.at(CALLED);
    await keychainDiagnosis(w);
    await w.call("web_fetch", { deniedHosts: ["api.example.com"] });
    await w.call("svc_restart", { startDenied: "Operation not permitted", startProgram: "/bin/launchctl" });
    const r = await w.owner("/fushi fix");
    assert.equal(r.said.length, 1);
    const lines = (r.said[0] ?? "").split("\n");
    assert.match(lines[0] ?? "", /^Tools whose health record names a fix their pack can declare/);
    assert.deepEqual(lines.slice(1), [
      "- `doc_read` (pack acme): likely kept from the Keychain (seen 2026-12-11 09:42 UTC); fix `keychain: true`: `/fushi fix doc_read`",
      "- `doc_write` (pack acme): not confirmed, it runs the same program as doc_read, which was kept from the Keychain; fix `keychain: true`: `/fushi fix doc_write`",
      "- `web_fetch` (pack acme): likely kept from the host api.example.com (seen 2026-12-11 09:42 UTC); fix `hosts: [api.example.com]`: `/fushi fix web_fetch`",
    ]);
    assert.equal(w.cards().length, 0);
    assert.equal(JSON.parse(w.rows("owner.command").at(-1)?.refs ?? "{}").listed, 3);
    assert.match(commandHelp("fix") ?? "", /^`\/fushi fix \[<tool>\]` — Applies the pack fix/);
  });

  it("the show line and the owner's notice end with the command where it applies", async () => {
    const w = world();
    await keychainDiagnosis(w);
    await w.call("web_fetch", { deniedHosts: ["api.example.com"] });
    await w.call("svc_restart", { startDenied: "Operation not permitted", startProgram: "/bin/launchctl" });
    const show = w.health.lines();
    assert.match(
      show.find((l) => l.startsWith("- doc_read")) ?? "",
      /applies it on one card: \{.*\}, or the owner sends `\/fushi fix doc_read`$/,
    );
    // A host's fix: the session never sees the host, so no `change` here, only the owner's command.
    const web = show.find((l) => l.startsWith("- web_fetch")) ?? "";
    assert.match(
      web,
      /; the owner sees the exact fix and can apply it on one card with `\/fushi fix web_fetch`$/,
    );
    assert.doesNotMatch(web, /api\.example\.com/);
    assert.doesNotMatch(show.find((l) => l.startsWith("- svc_restart")) ?? "", /\/fushi fix/);
    const notice = (tool: string) => w.told.find((t) => t.includes(`: ${tool} (pack acme) failed`)) ?? "";
    assert.match(
      notice("doc_read"),
      /To have me make it on one card \(the edit, then the install\), send `\/fushi fix doc_read`\.$/,
    );
    assert.match(
      notice("web_fetch"),
      /add `hosts: \[api\.example\.com\]` to it.*send `\/fushi fix web_fetch`\.$/,
    );
    assert.doesNotMatch(notice("svc_restart"), /\/fushi fix/);
  });
});
