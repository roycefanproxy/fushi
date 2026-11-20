// Genericity §6.1 (PR 1): fushid composed from a module map that holds only a fake adapter under `fake2` and
// a scripted runtime. Nothing of the Lark adapter is loaded: every ID is `fake2:…`, and the run goes end to
// end through the real composition: the lifecycle makes the adapter from the map, the history read on its
// first connection, the controls card, an owner DM and an allowlisted group message (intake, ACL, router,
// the scripted session, reply checks, outbox, membership, send), and an approval card's click.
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
