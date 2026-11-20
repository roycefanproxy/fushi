// `fushid --adapter-check [--adapter <name>]` (T5): the live check of a chat adapter from fushid's module map
// (the configured one by default; genericity §4.1.6 "Attest"). It connects with the module's secrets from the
// secrets file, prints every normalised event as one JSON line (message text shown only as its
// length unless --show-text), and with --send-card sends ONE test card to the owner's DM and waits for its
// button click. It never writes the registry and never prints a secret value. Stop a running fushid first:
// the long connection hands each event to only one connected client.
import { randomBytes } from "node:crypto";
import { tokenHash } from "../core/adapter/cards.ts";
import type { AdapterEvent, AdapterModule, CardToken, ChatAdapter } from "../core/adapter/contract.ts";
import { MemoryAdapterStore } from "../core/adapter/store.ts";
import { checkInternalId } from "../core/config/ids.ts";
import { AclSource, type Paths } from "../core/config/load.ts";
import { loadSecrets, type Secrets, SecretsError } from "../core/secrets/file.ts";

export interface AdapterCheckOptions {
  paths: Paths;
  /** The adapter to check (src/daemon/modules.ts picks it), and every name in the map (the IDs it may read). */
  module: AdapterModule;
  adapters: readonly string[];
  showText: boolean;
  sendCard: boolean;
  /** Where the test card goes; defaults to the ACL's owner. */
  to?: string;
  /** How long to wait for the click (default 5 minutes). */
  waitMs?: number;
  out: (line: string) => void;
  /** Resolves when the check should end without a card (Ctrl+C); defaults to SIGINT/SIGTERM. */
  until?: Promise<void>;
}

const CHECK_REF = "adapter-check";
const CHECK_CHOICES = ["ok"] as const;

/** Message text shown only as its length unless asked; nothing else in an event is a secret. */
export function printable(event: AdapterEvent, showText: boolean): Record<string, unknown> {
  if (event.type !== "message" || showText) return { ...event };
  return { ...event, text: `[${event.text.length} chars]` };
}

export async function runAdapterCheck(o: AdapterCheckOptions): Promise<number> {
  let secrets: Secrets | undefined;
  try {
    secrets = loadSecrets(o.paths.secretsDir, o.paths.secretsFile);
  } catch (err) {
    if (!(err instanceof SecretsError)) throw err;
    o.out(`adapter-check: ${err.message}`);
    return 1;
  }
  const missing = o.module.requiredSecrets.filter((n) => !secrets?.get(n));
  if (!secrets || missing.length > 0) {
    o.out(
      `adapter-check: set ${missing.join(", ")} in ${o.paths.secretsFile} first (see docs/m0/tasks.md, T5)`,
    );
    return 1;
  }
  const values = [...secrets.values()].filter((v) => v !== "");
  const redact = (s: string) => values.reduce((acc, v) => acc.split(v).join("[redacted]"), s);
  const say = (line: string) => o.out(redact(line));

  let owner: { id: string; tenantId: string } | undefined;
  try {
    owner = new AclSource(o.paths.aclFile, { adapters: o.adapters }).current().owner;
  } catch {
    owner = undefined;
  }
  const to = o.to ?? owner?.id;
  if (o.sendCard) {
    if (!to) {
      say(`adapter-check: --send-card needs --to ${o.module.name}:<your ID>, or an ACL file with the owner`);
      return 1;
    }
    const idCheck = checkInternalId(to, [o.module.name]);
    if (!idCheck.ok) {
      say(`adapter-check: --to: ${idCheck.reason}`);
      return 1;
    }
  }

  const store = new MemoryAdapterStore();
  let token: CardToken | undefined;
  let clicked: ((e: Extract<AdapterEvent, { type: "card_action" }>) => void) | undefined;
  let adapter: ChatAdapter | undefined;
  const sink = (event: AdapterEvent) => {
    say(JSON.stringify(printable(event, o.showText)));
    if (event.type === "bot_added" && adapter) {
      // Metadata only, as fushid does for the setup card: no message is read.
      adapter
        .groupMetadata(event.chatId, owner?.tenantId ?? event.tenantId, event.addedBy)
        .then((m) => say(`adapter-check: group metadata ${JSON.stringify(m)}`))
        .catch((err: unknown) => say(`adapter-check: group metadata failed: ${(err as Error).message}`));
    }
    if (event.type === "card_action" && token && event.value.nonce === token.nonce) clicked?.(event);
  };
  try {
    adapter = o.module.create({
      secrets,
      store,
      sink,
      link: {
        connected: () => say("adapter-check: connected"),
        disconnected: (error) => say(`adapter-check: disconnected (${error ?? "no reason"})`),
      },
      log: (m) => say(`adapter-check: ${m}`),
    });
  } catch (err) {
    say(`adapter-check: ${(err as Error).message}`);
    return 1;
  }

  try {
    await adapter.start();
  } catch (err) {
    say(`adapter-check: could not start: ${(err as Error).message}`);
    return 1;
  }
  const c = adapter.connection();
  say(
    `adapter-check: ${c.connected ? "connected" : `not connected yet (${c.error ?? "connecting"}), retrying`}`,
  );
  say(
    `adapter-check: printing normalised events${o.showText ? "" : " (message text as its length)"}; Ctrl+C ends`,
  );

  try {
    if (!o.sendCard || !to) {
      await (o.until ?? signal());
      return 0;
    }
    token = {
      purpose: "check",
      refId: CHECK_REF,
      hash: tokenHash("check", CHECK_REF, CHECK_CHOICES),
      nonce: randomBytes(16).toString("hex"),
    };
    const waitMs = o.waitMs ?? 5 * 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const click = new Promise<Extract<AdapterEvent, { type: "card_action" }> | undefined>((resolve) => {
      clicked = resolve;
      timer = setTimeout(() => resolve(undefined), waitMs);
      o.until?.then(() => resolve(undefined));
    }).finally(() => clearTimeout(timer));
    try {
      const sent = await adapter.send(
        { kind: "dm", personId: to },
        {
          form: "check",
          text: "This is FUSHI's adapter check. Click the button below; nothing else happens.",
          token,
          buttons: [{ label: "Click to confirm", choice: "ok", style: "primary" }],
        },
      );
      say(
        `adapter-check: test card sent to ${to} (message ${sent.messageId}); click it within ${Math.round(waitMs / 1000)} s`,
      );
    } catch (err) {
      clearTimeout(timer);
      say(`adapter-check: sending the test card failed: ${(err as Error).message}`);
      return 1;
    }
    const e = await click;
    if (!e) {
      say("adapter-check: RESULT no button callback arrived (check the card callback subscription)");
      return 1;
    }
    const byOwner = e.actorId === to;
    const valueOk = e.value.hash === token.hash && e.value.refId === CHECK_REF && e.value.choice === "ok";
    say(
      `adapter-check: RESULT button callback arrived from ${e.actorId} (${byOwner ? "the card's recipient" : "NOT the recipient"}), tenant ${e.tenantId}, value ${valueOk ? "matches" : "DOES NOT match"}`,
    );
    return byOwner && valueOk ? 0 : 1;
  } finally {
    await adapter.stop();
  }
}

function signal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}
