// fushid with the Lark adapter (mocked SDK): lifecycle state reporting and the live check command.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLarkAdapter, LARK_REQUIRED_SECRETS, larkAdapterModule } from "../src/adapters/lark/index.ts";
import { MemoryAdapterStore } from "../src/core/adapter/store.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { runAdapterCheck } from "../src/daemon/adapter-check.ts";
import { Daemon } from "../src/daemon/lifecycle.ts";
import { settle } from "./support/clock.ts";
import { FakeLarkPlatform } from "./support/lark-platform.ts";

const APP_ID = "cli_0123456789abcdef";
const SECRET = "super-secret-value-42";

describe("fushid with the Lark adapter", () => {
  it("needs the app ID and secret, and reports the connection to the lifecycle", async () => {
    assert.deepEqual(LARK_REQUIRED_SECRETS, ["LARK_APP_ID", "LARK_APP_SECRET"]);
    const platform = new FakeLarkPlatform();
    let secrets = new Map<string, string>();
    const daemon = new Daemon({
      console: { start: async () => {}, stop: async () => {} },
      loadSecrets: () => secrets,
      adapters: [
        {
          name: "lark",
          requiredSecrets: LARK_REQUIRED_SECRETS,
          create: (s, link) =>
            createLarkAdapter({
              secrets: s,
              store: new MemoryAdapterStore(),
              sink: () => {},
              link,
              sdk: platform.sdk(),
            }),
        },
      ],
    });
    await daemon.start();
    assert.equal(daemon.state, "limited");
    secrets = new Map([
      ["LARK_APP_ID", APP_ID],
      ["LARK_APP_SECRET", SECRET],
    ]);
    await daemon.secretsChanged();
    assert.equal(daemon.state, "running");
    platform.conn.callbacks.onReconnecting();
    assert.equal(daemon.state, "adapter_disconnected");
    assert.equal(daemon.snapshot().adapters[0]?.error, "reconnecting");
    platform.conn.callbacks.onReconnected();
    assert.equal(daemon.state, "running");
    await daemon.stop();
  });

  it("is adapter_disconnected (not running) when the first connection attempt fails", async () => {
    const platform = new FakeLarkPlatform();
    platform.botInfoMode = "network";
    const daemon = new Daemon({
      console: { start: async () => {}, stop: async () => {} },
      loadSecrets: () =>
        new Map([
          ["LARK_APP_ID", APP_ID],
          ["LARK_APP_SECRET", SECRET],
        ]),
      adapters: [
        {
          name: "lark",
          requiredSecrets: LARK_REQUIRED_SECRETS,
          create: (s, link) =>
            createLarkAdapter({
              secrets: s,
              store: new MemoryAdapterStore(),
              sink: () => {},
              link,
              sdk: platform.sdk(),
            }),
        },
      ],
    });
    await daemon.start();
    assert.equal(daemon.state, "adapter_disconnected");
    assert.match(daemon.snapshot().adapters[0]?.error ?? "", /bot info/);
    await daemon.stop();
  });

  it("refuses a malformed app ID without echoing it", () => {
    assert.throws(
      () =>
        createLarkAdapter({
          secrets: new Map([
            ["LARK_APP_ID", "nope"],
            ["LARK_APP_SECRET", SECRET],
          ]),
          store: new MemoryAdapterStore(),
          sink: () => {},
        }),
      (err: Error) => /LARK_APP_ID/.test(err.message) && !err.message.includes("nope"),
    );
  });
});

function home(secrets: string) {
  const dir = mkdtempSync(join(tmpdir(), "fushi-check-"));
  const paths = resolvePaths(dir);
  mkdirSync(paths.secretsDir, { mode: 0o700, recursive: true });
  chmodSync(paths.secretsDir, 0o700);
  writeFileSync(paths.secretsFile, secrets, { mode: 0o600 });
  return paths;
}

describe("fushid --adapter-check", () => {
  it("prints normalised events with text as its length, and never the secret", async () => {
    const paths = home(`LARK_APP_ID=${APP_ID}\nLARK_APP_SECRET=${SECRET}\n`);
    const platform = new FakeLarkPlatform();
    const lines: string[] = [];
    let end: () => void = () => {};
    const until = new Promise<void>((r) => {
      end = r;
    });
    const run = runAdapterCheck({
      paths,
      showText: false,
      sendCard: false,
      out: (l) => lines.push(l),
      module: larkAdapterModule({ sdk: platform.sdk() }),
      adapters: ["lark"],
      until,
    });
    while (platform.connections.length === 0) await settle(1);
    await settle();
    await platform.message({
      id: "om_1",
      chat: "oc_g",
      sender: { union: "on_me" },
      content: { text: "secret plans" },
    });
    end();
    assert.equal(await run, 0);
    const event = lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : undefined)).find(Boolean) as Record<
      string,
      unknown
    >;
    assert.equal(event.text, "[12 chars]");
    assert.equal(event.senderId, "lark:on_me");
    assert.ok(!lines.join("\n").includes(SECRET));
    assert.ok(!lines.join("\n").includes("secret plans"));
  });

  it("sends one test card and reports the button callback", async () => {
    const paths = home(`LARK_APP_ID=${APP_ID}\nLARK_APP_SECRET=${SECRET}\n`);
    const platform = new FakeLarkPlatform();
    const lines: string[] = [];
    const run = runAdapterCheck({
      paths,
      showText: false,
      sendCard: true,
      to: "lark:on_me",
      waitMs: 10_000,
      out: (l) => lines.push(l),
      module: larkAdapterModule({ sdk: platform.sdk() }),
      adapters: ["lark"],
    });
    while (!platform.calls.some((c) => c.api === "message.create")) await settle(1);
    const sends = platform.calls.filter((c) => c.api === "message.create");
    assert.equal(sends.length, 1);
    const data = sends[0]?.payload.data as { receive_id: string; content: string };
    assert.equal(data.receive_id, "on_me");
    const card = JSON.parse(data.content) as {
      body: { elements: Array<{ tag: string; behaviors?: Array<{ value: unknown }> }> };
    };
    const value = card.body.elements.find((e) => e.tag === "button")?.behaviors?.[0]?.value;
    await platform.deliver("card.action.trigger", {
      operator: { union_id: "on_me", tenant_key: platform.tenant },
      action: { tag: "button", value },
      context: { open_message_id: "om_sent_1", open_chat_id: "oc_dm_on_me" },
    });
    assert.equal(await run, 0);
    assert.match(lines.join("\n"), /RESULT button callback arrived from lark:on_me \(the card's recipient\)/);
    assert.equal(platform.calls.filter((c) => c.api === "message.create").length, 1);
  });

  it("explains what to set when the secrets are missing", async () => {
    const paths = home("OTHER=x\n");
    const lines: string[] = [];
    assert.equal(
      await runAdapterCheck({
        paths,
        module: larkAdapterModule(),
        adapters: ["lark"],
        showText: false,
        sendCard: false,
        out: (l) => lines.push(l),
      }),
      1,
    );
    assert.match(lines[0] ?? "", /set LARK_APP_ID, LARK_APP_SECRET/);
  });
});
