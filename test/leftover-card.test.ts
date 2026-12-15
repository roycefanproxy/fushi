// The leftover card (docs/m0/walkthroughs/safeguards.md §7 step 4, §8): at fushid's start, a process group the
// last fushid's sessions recorded that lost its leader and wasn't seen alive within the crash window can't be
// judged: a session's relay and another program that got the same group number look the same. It goes on one
// card in the owner's DM, with its processes' commands (shortened, secrets masked). End kills only a group
// that still has exactly the processes shown; Leave them and 24 h without an answer drop the records; nothing
// is killed without the click.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseCardValue } from "../src/adapters/lark/normalise.ts";
import { redeemCardAction } from "../src/core/adapter/cards.ts";
import type { CardActionEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { redactor } from "../src/core/approvals/redact.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { spawnStreaming } from "../src/core/process/spawn.ts";
import { commandLines, groupAlive, type MemberRow, memberTable } from "../src/core/process/tree.ts";
import {
  LEFTOVER_AUDIT,
  LEFTOVER_TTL_MS,
  LeftoverCards,
  type LeftoverGroup,
  type LeftoverProbe,
  sameMembers,
  shortCommand,
} from "../src/core/sessions/leftovers.ts";
import { ManualClock, settle, waitUntil } from "./support/clock.ts";
import { testIntake } from "./support/intake.ts";
import { alive } from "./support/real-cli.ts";
import { audits as auditRows, migratedRegistry } from "./support/registry.ts";

const OWNER = "lark:owner";
const DM = "lark:oc_dm";
const SECRET = "s3cr3t-app-value-1234";
const T0 = Date.parse("2026-11-26T09:00:00.000Z");
const H3 = 3 * 60 * 60_000;

type Approval = Extract<OutboundMessage, { form: "approval" }>;

/** A leftover card on a fake owner DM and a fake process table, its clock a manual one. */
function world(o: { probe?: LeftoverProbe; connected?: boolean } = {}) {
  const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-leftover-")), "registry.db"));
  const audit = new AuditLog(db, { secretValues: () => [SECRET] });
  const clock = new ManualClock();
  clock.now = T0;
  const table: { rows: MemberRow[] | undefined } = { rows: [] };
  const commands = new Map<number, string>();
  const signals: Array<[number, string]> = [];
  const probe: LeftoverProbe = o.probe ?? {
    members: () => table.rows?.map((r) => ({ ...r })),
    commands: async (pids) =>
      new Map(
        pids.flatMap((p) => (commands.has(p) ? [[p, { line: commands.get(p) as string, cut: false }]] : [])),
      ),
    signal: (pgid, sig) => {
      signals.push([pgid, sig]);
    },
  };
  const cards: Array<{ messageId: string; message: Approval }> = [];
  const edits: Array<{ messageId: string; message: Approval }> = [];
  const lines: string[] = [];
  const dropped: number[] = [];
  const state = { connected: o.connected ?? true };
  let n = 0;
  const cardsMod = new LeftoverCards({
    db,
    audit,
    owner: {
      sendCard: async (build) => {
        const messageId = `lark:om_card${++n}`;
        cards.push({ messageId, message: build(DM) as Approval });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
      send: async (m) => {
        if (m.form === "text") lines.push(m.text);
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_line${++n}` } };
      },
    },
    out: {
      edit: async (_chatId, messageId, message) => {
        edits.push({ messageId, message: message as Approval });
        return { ok: true, sent: { chatId: DM, messageId } };
      },
    },
    ownerId: () => OWNER,
    connected: () => state.connected,
    drop: (pgid) => dropped.push(pgid),
    redact: redactor(() => [SECRET]),
    probe,
    now: () => new Date(clock.now),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    graceMs: 20,
    newId: () => `leftovers_${++n}`,
  });
  /** The card as the owner sees it now. */
  const shown = (): { messageId: string; message: Approval } => {
    const first = cards[0];
    assert.ok(first, "a card was sent");
    const last = edits.filter((e) => e.messageId === first.messageId).at(-1);
    return last ?? first;
  };
  /** The owner taps a button on the card as it is now: the intake's token check, then the card's answer. */
  const tap = async (label: string) => {
    const { messageId, message } = shown();
    const b = message.buttons.find((x) => x.label === label);
    assert.ok(b, `no ${label} button: ${message.buttons.map((x) => x.label).join(", ")}`);
    const event: CardActionEvent = {
      type: "card_action",
      dedupId: `tap-${++n}`,
      receivedAt: new Date(clock.now).toISOString(),
      chatId: DM,
      messageId,
      actorId: OWNER,
      tenantId: "lark:t",
      value: { ...message.token, choice: b.choice },
    };
    const r = redeemCardAction(db, event, new Date(clock.now));
    assert.ok(r.ok, `the token took the tap: ${r.ok ? "" : r.reason}`);
    await cardsMod.click({ cardId: r.token.refId, choice: b.choice, by: OWNER, chatId: DM, messageId });
  };
  const audits = (decision?: string) =>
    auditRows(db, LEFTOVER_AUDIT, "actor", "decision", "reason", "refs")
      .map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }))
      .filter((r) => decision === undefined || r.decision === decision);
  return {
    db,
    clock,
    table,
    commands,
    signals,
    cards,
    edits,
    lines,
    dropped,
    state,
    cardsMod,
    shown,
    tap,
    audits,
  };
}

const row = (pid: number, pgid: number, startMs = T0 - H3): MemberRow => ({ pid, ppid: 1, pgid, startMs });
const group = (pgid: number, o: Partial<LeftoverGroup> = {}): LeftoverGroup => ({
  pgid,
  sessionIds: ["s1"],
  place: "your DM",
  at: T0 - 2 * H3,
  seen: T0 - H3,
  asked: T0,
  ...o,
});

/** Two leaderless groups: a shell loop and a sleep, and a node server with a secret in its arguments. */
function twoGroups(w: ReturnType<typeof world>) {
  w.table.rows = [row(41240, 41234), row(41241, 41234), row(51201, 51200), row(60000, 60000)];
  w.commands.set(41240, "sleep 600");
  w.commands.set(
    41241,
    `/bin/sh -c while :; do curl -s https://example.com/${"x".repeat(200)}; sleep 5; done`,
  );
  w.commands.set(51201, `node server.js --token=abc123def456 --key ${SECRET}`);
}

describe("the leftover card: what it lists", () => {
  it("one card: each group's number and its processes' commands, shortened and masked, an End per group and Leave them", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([
      group(41234),
      group(51200, { sessionIds: ["s2"], place: 'a group thread "deploys"' }),
    ]);
    assert.equal(w.cards.length, 1, "one card for both");
    const card = w.shown().message;
    assert.equal(card.title, "Processes a session may have left");
    assert.match(card.summary, /these 2 process groups/);
    assert.match(card.summary, /left them running for you to decide/);
    assert.match(card.action, /^Group 41234 · 2 processes · last seen alive 3 h ago · your DM$/m);
    assert.match(card.action, /^ {2}41240 {2}sleep 600$/m);
    assert.match(
      card.action,
      /^ {2}41241 {2}\/bin\/sh -c while :; do curl -s https:\/\/example\.com\/x{19}… sleep 5; done$/m,
    );
    assert.match(
      card.action,
      /^Group 51200 · 1 process · last seen alive 3 h ago · a group thread "deploys"$/m,
    );
    assert.ok(!card.action.includes(SECRET), "a known secret is masked");
    assert.ok(!card.action.includes("abc123def456"), "a credential-looking value is masked");
    assert.match(card.action, /node server\.js --token=\[redacted\] --key \[redacted\]/);
    assert.ok(!card.action.includes("60000"), "nothing else in the table");
    assert.deepEqual(
      card.buttons.map((b) => [b.label, b.choice]),
      [
        ["End 41234", "end_a"],
        ["End 51200", "end_b"],
        ["Leave them", "leave"],
      ],
    );
    assert.deepEqual(w.signals, [], "nothing ended without a click");
    const sent = w.audits("card_sent")[0];
    assert.deepEqual(sent?.refs.groups, [
      { pgid: 41234, sessionIds: ["s1"], processes: 2 },
      { pgid: 51200, sessionIds: ["s2"], processes: 1 },
    ]);
  });

  it("waits for the chat; a group gone (or its number another program's) by then is dropped, not listed", async () => {
    const w = world({ connected: false });
    w.table.rows = [row(41240, 41234), row(70000, 70000), row(70001, 70000)];
    await w.cardsMod.offer([group(41234), group(51200), group(70000)]);
    assert.equal(w.cards.length, 0, "no card while the chat is down");
    w.state.connected = true;
    await w.cardsMod.connected();
    assert.equal(w.cards.length, 1);
    assert.deepEqual(w.dropped.sort(), [51200, 70000]);
    assert.match(w.shown().message.action, /Group 51200: had ended by itself/);
    assert.match(w.shown().message.action, /Group 70000: its number is now another program's/);
    assert.deepEqual(
      w.shown().message.buttons.map((b) => b.label),
      ["End 41234", "Leave them"],
    );
    assert.deepEqual(w.signals, []);
  });

  it("shortens commands: long words and lines cut, a listing cut short loses its partial last word, control characters as spaces", () => {
    assert.equal(shortCommand({ line: "sleep 600", cut: false }), "sleep 600");
    assert.equal(shortCommand({ line: `a ${"b".repeat(60)}`, cut: false }), `a ${"b".repeat(39)}…`);
    assert.equal(
      shortCommand({ line: "curl --token=abcd", cut: true }),
      "curl …",
      "the cut word may be half a secret",
    );
    assert.equal(shortCommand({ line: "x\u0007y​z", cut: false }), "x y z");
    assert.equal(shortCommand(undefined), "(its command couldn't be read)");
    assert.equal(
      shortCommand({ line: Array.from({ length: 60 }, () => "word").join(" "), cut: false }).length,
      120,
    );
  });

  it("the same processes: the same pids, each started at the same time (to the second)", () => {
    const shown = [
      { pid: 1, startMs: 1_000 },
      { pid: 2, startMs: 5_000 },
    ];
    assert.ok(sameMembers(shown, [row(2, 9, 5_900), row(1, 9, 1_000)]));
    assert.ok(!sameMembers(shown, [row(1, 9, 1_000)]), "one gone");
    assert.ok(!sameMembers(shown, [row(1, 9, 1_000), row(2, 9, 5_000), row(3, 9, 6_000)]), "one more");
    assert.ok(!sameMembers(shown, [row(1, 9, 1_000), row(2, 9, 60_000)]), "a reused pid");
  });
});

describe("the leftover card: the owner's answers", () => {
  it("End with the same processes: SIGTERM, SIGCONT, then SIGKILL to that group only; its record dropped, audited", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234), group(51200)]);
    // Seconds later: `etime` rounds, the processes are the same.
    w.table.rows = (w.table.rows ?? []).map((r) => ({ ...r, startMs: r.startMs + 1_000 }));
    await w.tap("End 41234");
    assert.deepEqual(w.signals, [
      [41234, "SIGTERM"],
      [41234, "SIGCONT"],
      [41234, "SIGKILL"],
    ]);
    assert.deepEqual(w.dropped, [41234]);
    const card = w.shown().message;
    assert.match(card.action, /^Group 41234: ended \(2 processes\)$/m);
    assert.deepEqual(
      card.buttons.map((b) => b.label),
      ["End 51200", "Leave them"],
      "the other group is still open",
    );
    assert.equal(card.resolved, undefined);
    const ended = w.audits("ended")[0];
    assert.equal(ended?.actor, OWNER);
    assert.deepEqual(ended?.refs.pids, [41240, 41241]);
  });

  it("End after the processes changed: refused with a line, nothing killed; the card shows what is there now, and End takes that", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234), group(51200)]);
    // A relay: one generation gone, the next started.
    w.table.rows = [row(41241, 41234), row(41250, 41234, T0 + 60_000), row(51201, 51200)];
    w.commands.set(41250, "sleep 20");
    await w.tap("End 41234");
    assert.deepEqual(w.signals, [], "nothing killed");
    assert.deepEqual(w.dropped, []);
    assert.equal(w.lines.length, 1);
    assert.match(
      w.lines[0] as string,
      /^Group 41234 changed since the card showed it \(2 processes then, 2 processes now\), so nothing was ended\./,
    );
    const card = w.shown().message;
    assert.match(card.action, /^ {2}41250 {2}sleep 20$/m);
    assert.ok(!/^ {2}41240 /m.test(card.action), "the process gone isn't shown");
    assert.deepEqual(
      card.buttons.map((b) => b.label),
      ["End 41234", "End 51200", "Leave them"],
    );
    assert.equal(w.audits("refused")[0]?.reason, "its processes changed");
    // What the card shows now is what End compares against.
    await w.tap("End 41234");
    assert.deepEqual(w.signals, [
      [41234, "SIGTERM"],
      [41234, "SIGCONT"],
      [41234, "SIGKILL"],
    ]);
  });

  it("End when the group has emptied, or its number leads another program's group: dropped, nothing killed", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234), group(51200)]);
    w.table.rows = [row(51200, 51200, T0 + 1_000)];
    await w.tap("End 41234");
    await w.tap("End 51200");
    assert.deepEqual(w.signals, []);
    assert.deepEqual(w.dropped, [41234, 51200]);
    const card = w.shown().message;
    assert.match(card.action, /Group 41234: had ended by itself: nothing to end/);
    assert.match(card.action, /Group 51200: its number is now another program's: nothing was ended/);
    assert.equal(card.resolved, "Done: 2 gone.");
    assert.deepEqual(card.buttons, []);
  });

  it("End when the processes can't be listed: refused with a line, the group still open", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234)]);
    w.table.rows = undefined;
    await w.tap("End 41234");
    assert.deepEqual(w.signals, []);
    assert.match(
      w.lines[0] as string,
      /couldn't list this Mac's processes, so nothing in group 41234 was ended/,
    );
    assert.deepEqual(
      w.shown().message.buttons.map((b) => b.label),
      ["End 41234", "Leave them"],
    );
  });

  it("Leave them: every open group's record dropped, nothing killed, audited", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234), group(51200)]);
    await w.tap("Leave them");
    assert.deepEqual(w.signals, []);
    assert.deepEqual(w.dropped, [41234, 51200]);
    const card = w.shown().message;
    assert.equal(card.resolved, "Done: left 2 alone.");
    assert.equal(card.outcome, "denied");
    assert.deepEqual(card.buttons, []);
    assert.deepEqual(w.audits("left")[0]?.refs.groups, [41234, 51200]);
    assert.equal(w.audits("left")[0]?.actor, OWNER);
  });

  it("no answer in 24 h: the records dropped, nothing killed, a tap after it refused (a sleeping Mac too)", async () => {
    const w = world();
    twoGroups(w);
    // 51200 was asked about before a restart, 20 h ago: its 24 h end sooner.
    await w.cardsMod.offer([group(41234), group(51200, { asked: T0 - 20 * 60 * 60_000 })]);
    const before = w.shown().message;
    await w.clock.advance(4 * 60 * 60_000);
    assert.deepEqual(w.dropped, [51200]);
    assert.deepEqual(
      w.shown().message.buttons.map((b) => b.label),
      ["End 41234", "Leave them"],
    );
    // The machine sleeps through the rest: the minute's check after the wake drops it.
    await w.clock.sleep(LEFTOVER_TTL_MS);
    await w.clock.advance(60_000);
    assert.deepEqual(w.dropped, [51200, 41234]);
    const card = w.shown().message;
    assert.equal(card.resolved, "Done: 2 unanswered in 24 h, left alone.");
    assert.equal(card.outcome, "expired");
    assert.deepEqual(w.signals, [], "nothing killed without the click");
    assert.equal(w.audits("expired").length, 2);
    // The first card's button, tapped now: its token has expired.
    const r = redeemCardAction(
      w.db,
      {
        type: "card_action",
        dedupId: "late",
        receivedAt: new Date(w.clock.now).toISOString(),
        chatId: DM,
        messageId: w.cards[0]?.messageId as string,
        actorId: OWNER,
        tenantId: "lark:t",
        value: { ...before.token, choice: "end_a" },
      },
      new Date(w.clock.now),
    );
    assert.equal(r.ok, false);
  });

  it("a group asked about more than 24 h ago (before restarts) gets no card: dropped at once", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234, { asked: T0 - LEFTOVER_TTL_MS - 1 })]);
    assert.equal(w.cards.length, 0);
    assert.deepEqual(w.dropped, [41234]);
    assert.deepEqual(w.signals, []);
  });

  it("a card from before a restart: its tap edits it as out of date and kills nothing", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234)]);
    const old = w.shown();
    // The next fushid: a new card module on the same registry, which never sent that card.
    const next = world();
    const event: CardActionEvent = {
      type: "card_action",
      dedupId: "old",
      receivedAt: new Date(T0).toISOString(),
      chatId: DM,
      messageId: old.messageId,
      actorId: OWNER,
      tenantId: "lark:t",
      value: { ...old.message.token, choice: "end_a" },
    };
    const r = redeemCardAction(w.db, event, new Date(T0));
    assert.ok(r.ok);
    await next.cardsMod.click({
      cardId: r.token.refId,
      choice: "end_a",
      by: OWNER,
      chatId: DM,
      messageId: old.messageId,
    });
    assert.deepEqual(next.signals, []);
    assert.deepEqual(next.dropped, []);
    const edit = next.edits[0];
    assert.equal(edit?.messageId, old.messageId);
    assert.match(edit?.message.resolved ?? "", /^Out of date: nothing was ended/);
  });

  it("only the owner's tap on the card's own message reaches it (the intake checks the token), once; the Lark adapter reads the purpose back", async () => {
    const w = world();
    twoGroups(w);
    await w.cardsMod.offer([group(41234)]);
    const { messageId, message } = w.shown();
    const clicks: Array<{ cardId: string; choice: string; messageId: string }> = [];
    const intake = testIntake({
      db: w.db,
      audit: new AuditLog(w.db),
      acl: () => aclSchema(["lark"]).parse({ owner: { id: OWNER, tenantId: "lark:t" }, chats: [] }),
      leftovers: { click: (i) => void clicks.push(i) },
      // The card's clock: its token expires 24 h after it was issued, at T0, whatever today's date is.
      now: () => new Date(w.clock.now),
    });
    const tapBy = (actorId: string, on: string): CardActionEvent => ({
      type: "card_action",
      dedupId: `tap-${Math.random()}`,
      receivedAt: new Date(T0).toISOString(),
      chatId: DM,
      messageId: on,
      actorId,
      tenantId: "lark:t",
      value: { ...message.token, choice: "end_a" },
    });
    assert.equal(await intake.handle(tapBy(OWNER, "lark:om_elsewhere")), "rejected");
    assert.deepEqual(clicks, []);
    assert.equal(await intake.handle(tapBy(OWNER, messageId)), "accepted");
    assert.equal(await intake.handle(tapBy(OWNER, messageId)), "rejected", "single use");
    assert.deepEqual(clicks, [
      { cardId: message.token.refId, choice: "end_a", by: OWNER, chatId: DM, messageId },
    ]);
    const { purpose, refId, hash, nonce } = message.token;
    assert.equal(
      parseCardValue({ fushi: "1", p: purpose, r: refId, h: hash, n: nonce, c: "end_a" })?.purpose,
      "leftovers",
    );
  });

  it("more groups than buttons: the first ones get End, the rest theirs as those are answered", async () => {
    const w = world();
    const groups = Array.from({ length: 10 }, (_, i) => group(80000 + i * 10));
    w.table.rows = groups.map((g) => row(g.pgid + 1, g.pgid));
    await w.cardsMod.offer(groups);
    const labels = () => w.shown().message.buttons.map((b) => b.label);
    assert.equal(labels().length, 9);
    assert.equal(labels().at(-2), "End 80070");
    assert.match(w.shown().message.reasons.join("\n"), /End buttons for the first 8 groups/);
    await w.tap("End 80000");
    assert.ok(labels().includes("End 80080"));
    assert.deepEqual(new Set(w.signals.map(([g]) => g)), new Set([80000]));
  });

  it("ps missing a live group mid-handoff: offer re-reads (or retries) instead of dropping as gone, and End refuses instead of dropping", async () => {
    // 1. Single handoff miss on offer: re-read catches it and sends the card.
    let offerCalls = 0;
    const liveRow = row(41240, 41234);
    const w1 = world({
      probe: {
        members: () => (offerCalls++ === 0 ? [] : [liveRow]),
        commands: async () => new Map([[41240, { line: "sleep 600", cut: false }]]),
        signal: () => {},
        groupAlive: (g) => g === 41234,
      },
    });
    await w1.cardsMod.offer([group(41234)]);
    assert.equal(w1.cards.length, 1, "re-read caught the missed group and sent the card");
    assert.deepEqual(w1.dropped, [], "never dropped as gone while alive");
    assert.equal(offerCalls, 2);

    // 2. Persistent miss on offer: retries later without dropping the record, then sends once ps sees it.
    let stillMissing = true;
    const w2 = world({
      probe: {
        members: () => (stillMissing ? [] : [liveRow]),
        commands: async () => new Map([[41240, { line: "sleep 600", cut: false }]]),
        signal: () => {},
        groupAlive: (g) => g === 41234,
      },
    });
    await w2.cardsMod.offer([group(41234)]);
    assert.equal(w2.cards.length, 0, "waits for retry when ps still misses the live group");
    assert.deepEqual(w2.dropped, [], "record kept while groupAlive is true");
    stillMissing = false;
    await w2.clock.advance(60_000);
    await settle();
    assert.equal(w2.cards.length, 1, "retry sends the card once ps lists the group");

    // 3. Miss on End tap: refuses instead of marking gone and dropping the record.
    let endMissing = false;
    const w3 = world({
      probe: {
        members: () => (endMissing ? [] : [liveRow]),
        commands: async () => new Map([[41240, { line: "sleep 600", cut: false }]]),
        signal: () => {},
        groupAlive: (g) => g === 41234,
      },
    });
    await w3.cardsMod.offer([group(41234)]);
    assert.equal(w3.cards.length, 1);
    endMissing = true;
    await w3.tap("End 41234");
    assert.deepEqual(w3.dropped, [], "End never drops a live group missed by ps");
    assert.equal(w3.audits("refused").length, 1);
    assert.equal(w3.audits("gone").length, 0);
    assert.match(w3.lines[0] ?? "", /Tap End again/);
  });
});

describe("[mac] the leftover card with real processes", {
  skip: process.platform !== "darwin" && "the [mac] job runs it",
}, () => {
  /** A leaderless group: a shell that backgrounds two sleeps and exits; they stay in its group. */
  async function leaderless(): Promise<{ pgid: number; pids: number[] }> {
    const sh = spawnStreaming(["/bin/sh", "-c", "sleep 300 & sleep 300 & exit 0"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
    });
    const pgid = sh.pid as number;
    await waitUntil(
      () => !alive(pgid) && (memberTable() ?? []).filter((r) => r.pgid === pgid).length === 2,
      10_000,
      50,
    );
    return { pgid, pids: (memberTable() ?? []).filter((r) => r.pgid === pgid).map((r) => r.pid) };
  }

  it("[mac] End with the same processes kills the group; End after one of them changed kills nothing", async () => {
    const a = await leaderless();
    const b = await leaderless();
    try {
      const w = world({
        probe: {
          members: () => memberTable(),
          commands: (pids) => commandLines(pids),
          signal: (pgid, sig) => {
            if (pgid === a.pgid || pgid === b.pgid) process.kill(-pgid, sig);
          },
          groupAlive,
        },
      });
      w.clock.now = Date.now();
      await w.cardsMod.offer([
        group(a.pgid, { asked: w.clock.now, seen: w.clock.now - H3 }),
        group(b.pgid, { asked: w.clock.now, seen: w.clock.now - H3 }),
      ]);
      const card = w.shown().message;
      for (const pid of [...a.pids, ...b.pids])
        assert.match(card.action, new RegExp(`^ {2}${pid} {2}sleep 300$`, "m"));
      // One of b's processes ends (a relay's turn): b is no longer what the card showed.
      process.kill(b.pids[0] as number, "SIGKILL");
      await waitUntil(() => !alive(b.pids[0] as number), 10_000);
      await w.tap(`End ${b.pgid}`);
      await settle();
      assert.ok(alive(b.pids[1] as number), "nothing in the changed group was killed");
      assert.match(w.lines[0] as string, new RegExp(`^Group ${b.pgid} changed`));
      await w.tap(`End ${a.pgid}`);
      await waitUntil(() => a.pids.every((p) => !alive(p)), 10_000);
      assert.ok(alive(b.pids[1] as number), "only the group tapped");
    } finally {
      for (const g of [a.pgid, b.pgid])
        try {
          process.kill(-g, "SIGKILL");
        } catch {}
    }
  });
});
