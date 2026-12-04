// Genericity §6.1 (PR 1): fushid composed from a module map that holds only a fake adapter under `fake2` and
// a scripted runtime. Nothing of the Lark adapter is loaded: every ID is `fake2:…`, and the run goes end to
// end through the real composition: the lifecycle makes the adapter from the map, the history read on its
// first connection, the controls card, an owner DM and an allowlisted group message (intake, ACL, router,
// the scripted session, reply checks, outbox, membership, send), an approval card's click, and the kill
// switch from the controls card (a start posts a fresh card after its started line, a limited start's too).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { FakeAdapter } from "../src/adapters/fake/index.ts";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { openRegistry, recordedAdapter } from "../src/core/registry/index.ts";
import { compose, type Fushid } from "../src/daemon/compose.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { settle } from "./support/clock.ts";
import { fakeAdapterModule, scriptedRuntimeModule } from "./support/fake-modules.ts";
import type { Script } from "./support/scripted-runtime.ts";

const P = "fake2";
const id = (x: string) => `${P}:${x}`;

const ACL = [
  `owner: { id: '${id("owner")}', tenantId: '${id("home")}' }`,
  "chats:",
  `  - { id: '${id("g1")}', kind: team, answer: everyone, mode: mention }`,
].join("\n");

/** The owner's session answers each turn; an "install jq" turn first runs a command that needs approval. */
const script: Script = (ctx) => {
  const text = typeof ctx.input.content === "string" ? ctx.input.content : JSON.stringify(ctx.input.content);
  if (ctx.spec.profile === "owner" && text.includes("install jq"))
    return [
      { tool: "Bash", input: { command: "brew install jq" } },
      { tool: "mcp__fushi__reply", input: { text: "Installed." } },
      { end: true },
    ];
  return [
    {
      tool: "mcp__fushi__reply",
      input: { text: ctx.spec.profile === "owner" ? "Hello owner." : "Hello group." },
    },
    { end: true },
  ];
};

const textOf = (m: OutboundMessage) => ("text" in m ? String(m.text) : "");

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await settle(20);
  }
}

describe("compose with a second adapter only (no Lark)", () => {
  const stops: Array<() => Promise<unknown>> = [];
  after(async () => {
    for (const s of stops) await s();
  });

  it("runs end to end on fake2: history, controls card, owner DM, group reply, approval click", async () => {
    const home = mkdtempSync(join(tmpdir(), "fc2-"));
    const paths = resolvePaths(home, "fushi");
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.aclFile, ACL);
    writeFileSync(paths.personaConfigFile, "adapter: fake2\n");
    mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(paths.secretsDir, 0o700);
    writeFileSync(paths.secretsFile, "FAKE2_BOT_TOKEN=t0ken-fake2-value\n", { mode: 0o600 });

    const fake2 = fakeAdapterModule(P, {
      requiredSecrets: ["FAKE2_BOT_TOKEN"],
      secretEnvPatterns: [/^FAKE2_/i],
    });
    const runtime = scriptedRuntimeModule(script);
    const modules = { adapters: { [P]: fake2 }, runtime };
    const db = openRegistry(paths.registryFile);
    const fushid: Fushid = compose({
      modules,
      paths,
      config: loadConfig(paths, { adapters: [P] }),
      db,
      notices: daemonNotices(),
      startedAt: new Date(Date.now() - 60_000),
      log: () => {},
      exit: () => {},
    });
    stops.push(() => fushid.shutdown("console"));
    // The registry now names the adapter it belongs to.
    assert.equal(recordedAdapter(db), P);

    // The lifecycle makes the adapter from the map once its secret is set.
    await fushid.daemon.start();
    assert.equal(fake2.made.length, 1);
    const made = fake2.made[0];
    assert.ok(made);
    const chat: FakeAdapter = made.adapter;
    assert.equal(chat.name, P);
    assert.deepEqual(
      fushid.daemon.snapshot().adapters.map((a) => a.name),
      [P],
    );

    // The platform: the owner's DM and an allowlisted group; one group message sent while nobody listened.
    chat.addDm("dm1", "owner", "home");
    chat.addGroup("g1", { name: "Team", members: { owner: "home", alice: "home" } });
    chat.postWhileDown({
      id: "m-away",
      chat: "g1",
      sender: "alice",
      tenant: "home",
      text: "while you were out",
    });

    // The first connection: the history read and the controls card.
    chat.restore();
    await until("the history read", () => chat.historyReads.some((r) => r.chat === "g1"));
    await until("the controls card", () => chat.sent.some((s) => s.message.form === "controls"));

    // An owner DM: a session answers it.
    chat.deliverMessage({ id: "m1", chat: "dm1", sender: "owner", tenant: "home", text: "hi" });
    await until("the owner's reply", () =>
      chat.sent.some((s) => s.chat === "dm1" && textOf(s.message) === "Hello owner."),
    );

    // An allowlisted group message that mentions FUSHI: the group session answers in the group.
    chat.deliverMessage({
      id: "m2",
      chat: "g1",
      sender: "alice",
      tenant: "home",
      text: "<@bot> what's up?",
      mentionsBot: true,
    });
    await until("the group's reply", () =>
      chat.sent.some((s) => s.chat === "g1" && textOf(s.message) === "Hello group."),
    );

    // An approval: the owner's session runs a risky command; the card goes to the owner, the click lets it run.
    chat.deliverMessage({
      id: "m3",
      chat: "dm1",
      sender: "owner",
      tenant: "home",
      text: "install jq please",
    });
    await until("the approval card", () => chat.sent.some((s) => s.message.form === "approval"));
    const card = chat.sent.find((s) => s.message.form === "approval");
    assert.ok(card && card.message.form === "approval");
    made.options.sink({
      type: "card_action",
      dedupId: id("click-1"),
      receivedAt: new Date().toISOString(),
      chatId: id(card.chat),
      messageId: id(card.messageId),
      actorId: id("owner"),
      tenantId: id("home"),
      value: { ...card.message.token, choice: "approve" },
    });
    await until("the reply after the approval", () =>
      chat.sent.some((s) => s.chat === "dm1" && textOf(s.message) === "Installed."),
    );

    // The kill switch from the DM: Stop on the controls card, then Start on the stop confirmation. The start
    // posts a fresh controls card right after its started line, and the first card says it was replaced.
    type SentMsg = (typeof chat.sent)[number];
    const isControlsCard = (x: SentMsg) =>
      x.op === "create" && x.message.form === "controls" && x.message.title === undefined;
    const isStopCard = (x: SentMsg) =>
      x.op === "create" && x.message.form === "controls" && x.message.title === "FUSHI stopped";
    const tap = (messageId: string, choice: string, n: number) => {
      // The card as last sent or edited: only that version's token counts.
      const last = chat.sent.filter((x) => x.messageId === messageId && x.message.form === "controls").at(-1);
      assert.ok(last && last.message.form === "controls");
      made.options.sink({
        type: "card_action",
        dedupId: id(`kill-${n}`),
        receivedAt: new Date().toISOString(),
        chatId: id(last.chat),
        messageId: id(messageId),
        actorId: id("owner"),
        tenantId: id("home"),
        value: { ...last.message.token, choice },
      });
    };
    const firstCard = chat.sent.find(isControlsCard);
    assert.ok(firstCard);
    tap(firstCard.messageId, "stop", 1);
    await until("the stop confirmation", () => chat.sent.some(isStopCard));
    const stopCard = chat.sent.find(isStopCard);
    assert.ok(stopCard);
    tap(stopCard.messageId, "start", 2);
    await until("a fresh controls card", () => chat.sent.filter(isControlsCard).length === 2);
    await until("the first card retired", () =>
      chat.sent.some(
        (x) =>
          x.messageId === firstCard.messageId &&
          x.message.form === "controls" &&
          x.message.state === "replaced",
      ),
    );
    const line = chat.sent.findIndex(
      (x) => x.op === "create" && textOf(x.message).startsWith("FUSHI started at"),
    );
    const fresh = chat.sent.findIndex((x) => isControlsCard(x) && x.messageId !== firstCard.messageId);
    assert.ok(line >= 0 && fresh > line, `started line at ${line}, fresh card at ${fresh}`);
    assert.equal(chat.sent[fresh]?.message.form === "controls" && chat.sent[fresh]?.message.state, "running");

    // The command ran after the click, not before.
    const steps = runtime.runtime.sessions.flatMap((x) => x.results.flat());
    assert.equal(steps.find((r) => r.tool === "Bash")?.decision, "allow");
    // The history read handed the message sent while nobody listened to the intake, as a live one would be.
    assert.ok(db.prepare("SELECT 1 FROM event_dedup WHERE dedup_id = ?").get(id("message-m-away")));

    // Every ID that went out is the second adapter's; nothing was sent anywhere else.
    for (const s of chat.sent) assert.ok(["dm1", "g1"].includes(s.chat), s.chat);
    const ids = (db.prepare("SELECT chat_id FROM chat_messages").all() as Array<{ chat_id: string }>).map(
      (r) => r.chat_id,
    );
    assert.ok(ids.length > 0);
    for (const c of ids) assert.ok(c.startsWith(`${P}:`), c);
  });

  /**
   * fushid composed over fake2, its owner's DM there from the adapter's first moment; `secret`: the bot
   * secret is set (else a limited start).
   */
  const composed = (o: { secret: boolean; logs?: string[] }) => {
    const home = mkdtempSync(join(tmpdir(), "fc2-"));
    const paths = resolvePaths(home, "fushi");
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.aclFile, ACL);
    writeFileSync(paths.personaConfigFile, "adapter: fake2\n");
    mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(paths.secretsDir, 0o700);
    const setSecret = () =>
      writeFileSync(paths.secretsFile, "FAKE2_BOT_TOKEN=t0ken-fake2-value\n", { mode: 0o600 });
    if (o.secret) setSecret();
    const fake2 = fakeAdapterModule(P, {
      requiredSecrets: ["FAKE2_BOT_TOKEN"],
      secretEnvPatterns: [/^FAKE2_/i],
    });
    const withDm: typeof fake2 = {
      ...fake2,
      create: (options) => {
        const adapter = fake2.create(options) as FakeAdapter;
        adapter.addDm("dm1", "owner", "home");
        return adapter;
      },
    };
    const fushid: Fushid = compose({
      modules: { adapters: { [P]: withDm }, runtime: scriptedRuntimeModule(script) },
      paths,
      config: loadConfig(paths, { adapters: [P] }),
      db: openRegistry(paths.registryFile),
      notices: daemonNotices(),
      startedAt: new Date(Date.now() - 60_000),
      log: (m) => o.logs?.push(m),
      exit: () => {},
    });
    stops.push(() => fushid.shutdown("console"));
    return { fushid, fake2, setSecret };
  };
  type SentMsg = FakeAdapter["sent"][number];
  const isControlsCard = (x: SentMsg) =>
    x.op === "create" && x.message.form === "controls" && x.message.title === undefined;
  const isStartedLine = (x: SentMsg) => x.op === "create" && textOf(x.message).startsWith("FUSHI started at");
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Limited, stopped and started from the console, then the secret set: the lines wait for the chat. */
  const startedWhileLimited = async () => {
    const c = composed({ secret: false });
    await c.fushid.daemon.start();
    assert.equal(c.fushid.daemon.state, "limited");
    c.fushid.console.killSwitch.stop("console");
    c.fushid.console.killSwitch.start("console");
    await wait(50);
    // The secret is set: the adapter starts (the card's view sees it running), then connects.
    c.setSecret();
    await c.fushid.daemon.secretsChanged();
    const chat = c.fake2.made[0]?.adapter;
    assert.ok(chat);
    await wait(50);
    return chat;
  };

  /** The started line comes before the controls card, and there is one card. */
  const lineThenCard = async (chat: FakeAdapter) => {
    await until("the started line", () => chat.sent.some(isStartedLine));
    await until("the controls card", () => chat.sent.some(isControlsCard));
    const line = chat.sent.findIndex(isStartedLine);
    const card = chat.sent.findIndex(isControlsCard);
    assert.ok(line >= 0 && card > line, `started line at ${line}, controls card at ${card}`);
    assert.equal(chat.sent[card]?.message.form === "controls" && chat.sent[card]?.message.state, "running");
    assert.equal(chat.sent.filter(isControlsCard).length, 1);
  };

  it("a start while limited: at the first connection the controls card follows the started line", async () => {
    const chat = await startedWhileLimited();
    chat.restore();
    await lineThenCard(chat);
  });

  it("a start while limited and a connection that flaps: the card still follows the started line", async () => {
    const chat = await startedWhileLimited();
    // Connected, dropped and connected again before the held lines are out.
    chat.restore();
    chat.drop();
    chat.restore();
    await lineThenCard(chat);
  });

  it("a clean shutdown marks the controls card down, through the outbox", async () => {
    const logs: string[] = [];
    const c = composed({ secret: true, logs });
    await c.fushid.daemon.start();
    const chat = c.fake2.made[0]?.adapter;
    assert.ok(chat);
    chat.restore();
    await until("the controls card", () => chat.sent.some(isControlsCard));
    const card = chat.sent.find(isControlsCard);
    assert.ok(card);
    await c.fushid.shutdown("console");
    const last = chat.sent.filter((x) => x.messageId === card.messageId).at(-1);
    assert.deepEqual([last?.op, last?.message.form === "controls" && last.message.state], ["edit", "down"]);
    assert.deepEqual(
      logs.filter((l) => l.startsWith("controls card:")),
      [],
    );
  });

  it("a reconnection during the shutdown changes nothing on the card: it ends on Down", async () => {
    const logs: string[] = [];
    const c = composed({ secret: true, logs });
    await c.fushid.daemon.start();
    const chat = c.fake2.made[0]?.adapter;
    assert.ok(chat);
    chat.restore();
    await until("the controls card", () => chat.sent.some(isControlsCard));
    const card = chat.sent.find(isControlsCard);
    assert.ok(card);
    // The connection comes back (again) just as the shutdown marks the card down: its `ensure()` follows.
    const edit = chat.edit.bind(chat);
    chat.edit = async (chatId, messageId, message) => {
      if (message.form === "controls" && message.state === "down") chat.restore();
      return edit(chatId, messageId, message);
    };
    await c.fushid.shutdown("console");
    await wait(50);
    const last = chat.sent.filter((x) => x.messageId === card.messageId).at(-1);
    assert.deepEqual([last?.op, last?.message.form === "controls" && last.message.state], ["edit", "down"]);
    assert.equal(chat.sent.filter(isControlsCard).length, 1);
    assert.deepEqual(
      logs.filter((l) => l.startsWith("controls card:")),
      [],
    );
  });

  it("loads nothing of the Lark adapter", async () => {
    // A fresh process: compose, the daemon and this test's map, and no module under src/adapters/lark.
    const { spawnProcess } = await import("../src/core/process/spawn.ts");
    const code = [
      "const seen = [];",
      "const { registerHooks } = await import('node:module');",
      "registerHooks({ resolve(s, c, next) { const r = next(s, c); seen.push(r.url); return r; } });",
      `await import(${JSON.stringify(new URL("./support/fake-modules.ts", import.meta.url).href)});`,
      `await import(${JSON.stringify(new URL("../src/daemon/compose.ts", import.meta.url).href)});`,
      "const lark = seen.filter((u) => /\\/src\\/adapters\\/lark\\//.test(u));",
      "console.log(JSON.stringify({ total: seen.length, lark }));",
    ].join("\n");
    const r = await spawnProcess([process.execPath, "--input-type=module", "-e", code], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 60_000,
      capture: { bytes: 1_000_000 },
    });
    assert.equal(r.exitCode, 0, r.stderr.text);
    const out = JSON.parse(r.stdout.text.trim().split("\n").at(-1) ?? "{}") as {
      total: number;
      lark: string[];
    };
    assert.ok(out.total > 50, `only ${out.total} modules seen`);
    assert.deepEqual(out.lark, []);
  });
});
