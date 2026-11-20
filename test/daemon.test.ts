import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { loadSecrets, type Secrets, SecretsError } from "../src/core/secrets/file.ts";
import {
  type AdapterLink,
  type AdapterSpec,
  type ChatAdapter,
  Daemon,
  type SecretsSource,
} from "../src/daemon/lifecycle.ts";

class FakeConsole {
  log: string[] = [];
  async start() {
    this.log.push("console.start");
  }
  async stop() {
    this.log.push("console.stop");
  }
}

class FakeAdapterSpec implements AdapterSpec {
  readonly name = "fake";
  readonly requiredSecrets = ["BOT_SECRET"];
  created: Secrets[] = [];
  started = 0;
  stopped = 0;
  failStarts = 0;
  failWith = "connect failed";
  links: AdapterLink[] = [];
  create(secrets: Secrets, link: AdapterLink): ChatAdapter {
    this.created.push(secrets);
    this.links.push(link);
    return {
      start: async () => {
        if (this.failStarts > 0) {
          this.failStarts--;
          throw new Error(this.failWith);
        }
        this.started++;
      },
      stop: async () => {
        this.stopped++;
      },
    };
  }
}

function setup(initial: Secrets | undefined | Error) {
  let current = initial;
  const source: SecretsSource = () => {
    if (current instanceof Error) throw current;
    return current;
  };
  const consoleServer = new FakeConsole();
  const spec = new FakeAdapterSpec();
  const daemon = new Daemon({ console: consoleServer, adapters: [spec], loadSecrets: source });
  return {
    daemon,
    consoleServer,
    spec,
    set: (s: Secrets | undefined | Error) => {
      current = s;
    },
  };
}

describe("fushid startup state machine", () => {
  it("without the bot secret starts only the console", async () => {
    const { daemon, consoleServer, spec } = setup(undefined);
    await daemon.start();
    assert.equal(daemon.state, "limited");
    assert.deepEqual(consoleServer.log, ["console.start"]);
    assert.equal(spec.created.length, 0);
    assert.deepEqual(daemon.snapshot(), {
      state: "limited",
      limited: true,
      adapters: [{ name: "fake", connected: false, missingSecrets: ["BOT_SECRET"] }],
    });
  });

  it("an empty secret value counts as missing", async () => {
    const { daemon, spec } = setup(new Map([["BOT_SECRET", ""]]));
    await daemon.start();
    assert.equal(daemon.state, "limited");
    assert.equal(spec.created.length, 0);
  });

  it("setting the secret starts the adapter", async () => {
    const { daemon, spec, set } = setup(undefined);
    await daemon.start();
    set(new Map([["BOT_SECRET", "s"]]));
    await daemon.secretsChanged();
    assert.equal(daemon.state, "running");
    assert.equal(spec.started, 1);
    assert.equal(spec.created[0]?.get("BOT_SECRET"), "s");
    assert.equal(daemon.snapshot().limited, false);
    // A second reload doesn't start it twice.
    await daemon.secretsChanged();
    assert.equal(spec.created.length, 1);
  });

  it("with the secret already set starts console and adapter", async () => {
    const { daemon, consoleServer, spec } = setup(new Map([["BOT_SECRET", "s"]]));
    await daemon.start();
    assert.equal(daemon.state, "running");
    assert.deepEqual(consoleServer.log, ["console.start"]);
    assert.equal(spec.started, 1);
  });

  it("refuses to start at all on a loose secrets file", async () => {
    const { daemon, consoleServer, spec } = setup(new SecretsError("secrets file is 644, want 600"));
    await assert.rejects(daemon.start(), SecretsError);
    assert.equal(daemon.state, "down");
    assert.deepEqual(consoleServer.log, []);
    assert.equal(spec.created.length, 0);
  });

  it("a loose file on reload is refused and changes nothing", async () => {
    const { daemon, spec, set } = setup(undefined);
    await daemon.start();
    set(new SecretsError("loose"));
    await assert.rejects(daemon.secretsChanged(), SecretsError);
    assert.equal(daemon.state, "limited");
    assert.equal(spec.created.length, 0);
  });

  it("an adapter that fails to start is adapter_disconnected, not limited, and a reload retries it", async () => {
    const { daemon, spec } = setup(new Map([["BOT_SECRET", "s3cr3t-value"]]));
    spec.failStarts = 1;
    spec.failWith = "auth failed for s3cr3t-value";
    await daemon.start();
    assert.equal(daemon.state, "adapter_disconnected");
    assert.equal(daemon.snapshot().limited, false);
    assert.equal(daemon.snapshot().adapters[0]?.error, "auth failed for [redacted]");
    await daemon.secretsChanged();
    assert.equal(daemon.state, "running");
  });

  it("a connected adapter that drops reports adapter_disconnected, and back to running on reconnect", async () => {
    const { daemon, spec } = setup(new Map([["BOT_SECRET", "bot-secret-value"]]));
    const seen: string[] = [];
    daemon.onChange((snap) => seen.push(snap.state));
    await daemon.start();
    spec.links[0]?.disconnected("socket closed");
    assert.equal(daemon.state, "adapter_disconnected");
    assert.deepEqual(daemon.snapshot().adapters[0], {
      name: "fake",
      connected: false,
      missingSecrets: [],
      error: "socket closed",
    });
    spec.links[0]?.disconnected("socket closed");
    spec.links[0]?.connected();
    assert.equal(daemon.state, "running");
    assert.deepEqual(seen, ["running", "adapter_disconnected", "running"]);
  });

  it("stop stops the adapter and the console; start before stop is refused", async () => {
    const { daemon, consoleServer, spec } = setup(new Map([["BOT_SECRET", "s"]]));
    await daemon.start();
    await assert.rejects(daemon.start());
    await daemon.stop();
    assert.equal(daemon.state, "down");
    assert.equal(spec.stopped, 1);
    assert.deepEqual(consoleServer.log, ["console.start", "console.stop"]);
    await assert.rejects(daemon.secretsChanged());
  });

  it("works against the real secrets file and audits each step without secret values", async () => {
    const home = mkdtempSync(join(tmpdir(), "fushi-daemon-"));
    const paths = resolvePaths(home, "fushi");
    const db = openRegistry(paths.registryFile);
    const spec = new FakeAdapterSpec();
    const audit = new AuditLog(db, { secretValues: () => daemon.secrets.values() });
    const daemon = new Daemon({
      console: new FakeConsole(),
      adapters: [spec],
      loadSecrets: () => loadSecrets(paths.secretsDir, paths.secretsFile),
      audit,
    });
    await daemon.start();
    assert.equal(daemon.state, "limited");

    mkdirSync(paths.secretsDir, { mode: 0o700 });
    writeFileSync(paths.secretsFile, "BOT_SECRET=very-secret-value\n", { mode: 0o600 });
    chmodSync(paths.secretsFile, 0o600);
    await daemon.secretsChanged();
    assert.equal(daemon.state, "running");
    await daemon.stop();

    const rows = db
      .prepare("SELECT kind, decision, reason, refs FROM audit ORDER BY audit_id")
      .all() as Array<{
      kind: string;
      decision: string;
    }>;
    assert.deepEqual(
      rows.map((r) => `${r.kind}:${r.decision}`),
      ["daemon.start:limited", "daemon.secrets:running", "daemon.stop:down"],
    );
    assert.ok(!JSON.stringify(rows).includes("very-secret-value"));
    db.close();
  });
});
