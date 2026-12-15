// The safety cards' characterisation (test/owner-card-flows.test.ts): each feature whose owner card gates a
// risky action (a blocked host, a write grant, an approval), driven through the real OwnerDm, ChatOut, fake
// platform and intake, its outcome pinned as a snapshot: every message the platform saw (cards and edits,
// tokens included), every audit row, the card tokens and the feature's own rows (by named columns, so a
// migration that adds a column changes no snapshot), and the feature's log lines. Nonces (random) are numbered
// in the order the registry issued them; everything else is fixed by the world's clock, IDs and time zone, so
// a snapshot is the same on every run and machine. The snapshots (test/snapshots/owner-cards/) were made on
// `main` before the owner-card helper replaced each feature's hand-written plumbing: a refactor that leaves
// them alone changed none of that. `UPDATE_SNAPSHOTS=1` writes them instead.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeAdapter, fakeId as f } from "../../src/adapters/fake/index.ts";
import type { CardActionEvent, CardToken, OutboundMessage } from "../../src/core/adapter/contract.ts";
import { Intake, type IntakeOptions, type IntakeOutcome } from "../../src/core/adapter/intake.ts";
import { ChatOut } from "../../src/core/adapter/membership.ts";
import { OwnerDm } from "../../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../../src/core/adapter/store.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import { type Acl, aclSchema } from "../../src/core/config/schema.ts";
import type { Db } from "../../src/core/registry/index.ts";
import { settle } from "./clock.ts";
import { migratedRegistry } from "./registry.ts";

// Cards and logs show local times: one zone, whatever runs the test (a bare `node --test` too).
process.env.TZ = "UTC";

export const SNAPSHOT_DIR = fileURLToPath(new URL("../snapshots/owner-cards", import.meta.url));
export const UPDATE_SNAPSHOTS = process.env.UPDATE_SNAPSHOTS === "1";

export const NOW0 = new Date("2026-12-01T09:00:00.000Z");
export const HOME = "home";
export const OWNER = f("owner");
/** The owner's DM, as the core names it. */
export const DM = f("dm");

/**
 * The columns a snapshot pins of each table, named (never `SELECT *`): a migration that adds a column leaves
 * the snapshots alone. A table a flow pins must be listed here.
 */
const COLUMNS: Readonly<Record<string, readonly string[]>> = {
  card_tokens: [
    "nonce",
    "purpose",
    "ref_id",
    "hash",
    "choices",
    "chat_id",
    "message_id",
    "created_at",
    "expires_at",
    "used_at",
    "used_by",
    "used_choice",
  ],
  host_requests: [
    "request_id",
    "host",
    "session_id",
    "source",
    "created_at",
    "chat_id",
    "message_id",
    "status",
    "decided_at",
    "decided_by",
  ],
  write_grant_requests: [
    "request_id",
    "session_id",
    "folder",
    "target",
    "source",
    "outside_content",
    "status",
    "reason",
    "chat_id",
    "message_id",
    "created_at",
    "decided_at",
    "decided_by",
  ],
  write_grants: [
    "grant_id",
    "folder",
    "scope",
    "session_id",
    "request_id",
    "granted_at",
    "granted_by",
    "revoked_at",
    "revoked_by",
    "trusted",
  ],
  approvals: [
    "approval_id",
    "kind",
    "session_id",
    "chat_id",
    "requested_by",
    "reason",
    "action",
    "action_hash",
    "risk_reasons",
    "outside_content",
    "brief_id",
    "status",
    "requested_at",
    "expires_at",
    "decided_at",
    "decided_via",
    "resolved_reason",
  ],
};

/** `SELECT <its named columns> FROM <table> ORDER BY rowid`. */
function selectNamed(table: string): string {
  const columns = COLUMNS[table];
  assert.ok(columns, `name ${table}'s columns in COLUMNS (test/support/owner-cards.ts)`);
  return `SELECT ${columns.join(", ")} FROM ${table} ORDER BY rowid`;
}

type Hooks = Omit<IntakeOptions, "db" | "audit" | "acl" | "adapter" | "router" | "commands" | "approvals"> & {
  approvals?: IntakeOptions["approvals"];
  commands?: Partial<IntakeOptions["commands"]>;
};

export interface CardWorld {
  dir: string;
  db: Db;
  acl: Acl;
  audit: AuditLog;
  clock: { now: Date };
  adapter: FakeAdapter;
  /** What features get to edit their cards: the real ChatOut, unless `throwNextEdit` is set. */
  out: ChatOut & { throwNextEdit: boolean };
  /** The real OwnerDm behind `owner`. */
  ownerDm: OwnerDm;
  /** What features get as their owner: the real OwnerDm, unless `throwNext` is set. */
  owner: OwnerDm & { throwNext: boolean };
  /** Every feature's log lines, in order. */
  logs: string[];
  log: (message: string) => void;
  /** The intake's feature hooks: set them after the feature is made. */
  hooks: Hooks;
  intake: Intake;
  /** The newest version of each card message with buttons, newest last. */
  liveCards(): Array<{
    chat: string;
    messageId: string;
    message: Extract<OutboundMessage, { token: CardToken }>;
  }>;
  /** The owner's tap on a card through the intake (owner check, token redeemed), then settled. */
  tap(
    card: { chat: string; messageId: string; message: { token: CardToken } },
    choice: string,
  ): Promise<IntakeOutcome>;
  /** Everything the snapshot pins, nonces numbered. `tables` adds the feature's rows (columns in COLUMNS). */
  state(tables?: readonly string[]): unknown;
}

/**
 * A world with the owner's DM not yet recorded: the first card goes by the owner's ID, built for no chat,
 * then is edited at once with its chat's token (OwnerDm.sendCard); later cards go into the recorded DM.
 */
export function cardWorld(): CardWorld {
  const dir = mkdtempSync(join(tmpdir(), "fushi-owner-cards-"));
  const db = migratedRegistry(join(dir, "registry", "fushi.sqlite"));
  const acl = aclSchema(["fake"]).parse({ owner: { id: OWNER, tenantId: f(HOME) }, chats: [] });
  const clock = { now: NOW0 };
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: () => {},
    now: () => clock.now,
  });
  adapter.addDm("dm", "owner", HOME);
  const audit = new AuditLog(db, { now: () => clock.now });
  const chatOut = new ChatOut({ adapter: () => adapter, acl: () => acl });
  // An edit that throws (the features that catch it log it; the others let it go to their chain).
  const out = Object.assign(Object.create(chatOut) as ChatOut, { throwNextEdit: false });
  out.edit = async (chatId, messageId, message, options) => {
    if (out.throwNextEdit) {
      out.throwNextEdit = false;
      throw new Error("edit blew up");
    }
    return chatOut.edit(chatId, messageId, message, options);
  };
  for (const k of ["send", "unreact", "openProgress", "updateProgress", "closeProgress"] as const)
    (out as unknown as Record<string, unknown>)[k] = (chatOut[k] as (...a: unknown[]) => unknown).bind(
      chatOut,
    );
  const logs: string[] = [];
  const log = (message: string) => {
    logs.push(message);
  };
  const ownerDm = new OwnerDm({
    db,
    adapter: () => adapter,
    out: chatOut,
    acl: () => acl,
    audit,
    now: () => clock.now,
    log,
  });
  // A send that throws after building its card (a renderer or registry failure): the features that catch
  // it fail the card, the others let it go to their chain.
  const owner = Object.assign(Object.create(ownerDm) as OwnerDm, { throwNext: false });
  owner.sendCard = async (build, options) => {
    if (owner.throwNext) {
      owner.throwNext = false;
      build(DM);
      throw new Error("send blew up");
    }
    return ownerDm.sendCard(build, options);
  };
  owner.send = (message, options) => ownerDm.send(message, options);
  owner.chatId = () => ownerDm.chatId();
  owner.reachable = (a) => ownerDm.reachable(a);
  const hooks: Hooks = {};
  const noop = () => {};
  const options: IntakeOptions = {
    db,
    audit,
    acl: () => acl,
    adapter: () => adapter,
    router: { route: noop },
    commands: {
      command: noop,
      stopAll: (i) => hooks.commands?.stopAll?.(i),
      startAll: (i) => hooks.commands?.startAll?.(i),
      nonOwnerClicks: noop,
      cardClick: (i) => hooks.commands?.cardClick?.(i),
      groupAdded: noop,
      outsideMemberJoined: noop,
      arrivedWhileAway: noop,
    },
    approvals: { decide: (i) => hooks.approvals?.decide(i) },
    now: () => clock.now,
    log,
  };
  // The intake reads its hooks at each click: the features' are set on `hooks` once they exist.
  const intake = new Intake(
    new Proxy(options, {
      get: (target, key: string) =>
        key in hooks && key !== "commands" && key !== "approvals"
          ? (hooks as Record<string, unknown>)[key]
          : (target as unknown as Record<string, unknown>)[key],
    }),
  );
  let clicks = 0;
  const world: CardWorld = {
    dir,
    db,
    acl,
    audit,
    clock,
    adapter,
    out,
    ownerDm,
    owner,
    logs,
    log,
    hooks,
    intake,
    liveCards() {
      const newest = new Map<string, { chat: string; messageId: string; message: OutboundMessage }>();
      for (const s of adapter.sent)
        if (s.op === "create" || s.op === "edit" || s.op === "reply")
          newest.set(s.messageId, { chat: s.chat, messageId: s.messageId, message: s.message });
      return [...newest.values()]
        .filter((c) => "token" in c.message && "buttons" in c.message && c.message.buttons.length > 0)
        .map((c) => c as ReturnType<CardWorld["liveCards"]>[number]);
    },
    async tap(card, choice) {
      const event: CardActionEvent = {
        type: "card_action",
        dedupId: f(`click-${++clicks}`),
        receivedAt: clock.now.toISOString(),
        chatId: f(card.chat),
        messageId: f(card.messageId),
        actorId: OWNER,
        tenantId: f(HOME),
        value: { ...card.message.token, choice },
      };
      const r = await intake.handle(event);
      await settle();
      return r;
    },
    state(tables = []) {
      const rows = (sql: string) => db.prepare(sql).all() as Array<Record<string, unknown>>;
      const nonces = (rows("SELECT nonce FROM card_tokens ORDER BY rowid") as Array<{ nonce: string }>).map(
        (r) => r.nonce,
      );
      const value = {
        sent: adapter.sent.map((s) => ({
          op: s.op,
          chat: s.chat,
          messageId: s.messageId,
          ...(s.to ? { to: s.to } : {}),
          message: s.message,
        })),
        audit: rows("SELECT at, actor, kind, decision, reason, refs FROM audit ORDER BY audit_id").map(
          (r) => ({
            ...r,
            refs: JSON.parse(r.refs as string) as unknown,
          }),
        ),
        cardTokens: rows(selectNamed("card_tokens")),
        tables: Object.fromEntries(tables.map((t) => [t, rows(selectNamed(t))])),
        logs,
      };
      let text = JSON.stringify(value, null, 2);
      nonces.forEach((n, i) => {
        text = text.split(n).join(`<nonce ${i + 1}>`);
      });
      // The world's temp folder, however it is spelled (macOS's `/private` twin, its real path).
      for (const d of [...new Set([realpathSync(dir), dir])].flatMap((d) =>
        d.startsWith("/private/") ? [d, d.slice("/private".length)] : [`/private${d}`, d],
      ))
        text = text.split(d).join("<dir>");
      return JSON.parse(text) as unknown;
    },
  };
  return world;
}

/**
 * Compares `value` with the snapshot `name` (test/snapshots/owner-cards/<name>.json), or writes it under
 * `UPDATE_SNAPSHOTS=1`. A missing file fails: snapshots are made on purpose.
 */
export function assertSnapshot(name: string, value: unknown): void {
  const file = join(SNAPSHOT_DIR, `${name}.json`);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (UPDATE_SNAPSHOTS) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return;
  }
  assert.ok(existsSync(file), `no snapshot test/snapshots/owner-cards/${name}.json`);
  assert.equal(text, readFileSync(file, "utf8"), `test/snapshots/owner-cards/${name}.json differs`);
}
