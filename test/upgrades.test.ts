// Upgrades (upgrade walkthrough §1 journeys a–m, §2.2–§2.7): the command, the confirm card, the drain and
// its hold, the deadline question and the 2 h cap, the switch (next, state.json, the restart), and the
// reports at the next start. A real registry; fake releases, prepare, sessions and chat.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { releaseLines } from "../src/cli/commands.ts";
import { redeemCardAction } from "../src/core/adapter/cards.ts";
import type { CardActionEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { getCardToken, openRegistry } from "../src/core/registry/index.ts";
import type { RunningTurn } from "../src/core/sessions/manager-types.ts";
import { linkTarget, readState, type UpgradeState, writeState } from "../src/core/upgrade/files.ts";
import {
  type Assessment,
  type Releases,
  type ReleaseTag,
  releaseRefusal,
  sightTag,
} from "../src/core/upgrade/releases.ts";
import { recordFailedStart } from "../src/core/upgrade/trial.ts";
import {
  CARD_EXPIRY_MS,
  DRAIN_DEADLINE_MS,
  downForSwitch,
  getUpgrade,
  openUpgrade,
  type PrepareResult,
  takeShutdownWhy,
  UNANSWERED_CAP_MS,
  Upgrades,
} from "../src/core/upgrade/upgrades.ts";
import { daemonStatus } from "../src/daemon/status.ts";

const LIVE = "a".repeat(40);
const NEW = "b".repeat(40);
const T0 = Date.parse("2026-11-17T09:20:00.000Z");

const tag = (name: string, commit = NEW): ReleaseTag => ({
  tag: name,
  semver: { major: 0, minor: Number(name.split(".")[1]), patch: 0 },
  commit,
  annotated: true,
  date: "2026-11-17T08:00:00+08:00",
  message: "tests: 12 (run twice) · node 26.11.0 · schema 20 · floor 19",
  schema: 20,
  floor: 19,
});

function world(
  o: {
    prepare?: PrepareResult;
    refuse?: Assessment;
    none?: boolean;
    skipped?: Assessment[];
    offline?: "kept" | "nothing";
    stale?: string;
    /** A config change written and not yet confirmed (config-requests walkthrough §2.4). */
    configPending?: string;
    /** What GitHub's latest Release path answers; by default a fallback to the full scan. */
    latest?: Awaited<ReturnType<Releases["latest"]>>;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "fushi-upg-"));
  const app = join(home, "app");
  const liveSlot = join(app, LIVE.slice(0, 12));
  mkdirSync(liveSlot, { recursive: true });
  // The prepared slot, as prepare leaves it.
  mkdirSync(join(app, NEW.slice(0, 12), "src", "daemon"), { recursive: true });
  writeFileSync(join(app, NEW.slice(0, 12), "src", "daemon", "main.ts"), "");
  symlinkSync(liveSlot, join(app, "current"));
  const db = openRegistry(join(home, "registry", "fushi.sqlite"));
  const clock = { t: T0 };
  const now = () => new Date(clock.t);
  const audit = new AuditLog(db, { now });
  const sent: OutboundMessage[] = [];
  const edits: OutboundMessage[] = [];
  let n = 0;
  const failing = { sends: false };
  const owner = {
    send: async (m: OutboundMessage) => {
      if (failing.sends) return { ok: false };
      sent.push(m);
      return { ok: true, sent: { chatId: "lark:dm", messageId: `m${++n}` } };
    },
    sendCard: async (b: (c: string) => OutboundMessage) => owner.send(b("lark:dm")),
    chatId: () => "lark:dm",
  };
  const out = {
    edit: async (_c: string, _m: string, msg: OutboundMessage) => {
      edits.push(msg);
      return { ok: true };
    },
  };
  const running: RunningTurn[] = [];
  const holds: Array<string | undefined> = [];
  const released: string[] = [];
  const restarts: Array<Record<string, unknown>> = [];
  let trial = false;
  const prepared: PrepareResult = o.prepare ?? {
    ok: true,
    slot: join(app, NEW.slice(0, 12)),
    commit: NEW,
    describe: "v0.3.0",
    tag: "v0.3.0",
    schema: 20,
    floor: 19,
    check: {
      schema: {
        registry: 19,
        code: 20,
        floor: 19,
        new: [{ version: 20, name: "question cards", kind: "expand" }],
        canRun: true,
      },
    },
  };
  const prepares: string[] = [];
  const v030 = { ok: true as const, tag: tag("v0.3.0"), direction: "up" as const };
  const calls: string[] = [];
  const releases = {
    repo: "owner/fushi",
    latest: async () => {
      calls.push("latest");
      return o.latest ?? { kind: "fallback" as const, why: "none" as const };
    },
    fetch: async () => {
      calls.push("fetch");
      return o.offline ? { ok: false, reason: "could not resolve host", moved: [] } : { ok: true, moved: [] };
    },
    scannedAt: () => new Date(T0 - 60 * 60_000),
    scan: async () => [v030],
    downloaded: (c: string) =>
      o.offline === "kept" && c === NEW
        ? {
            repo: "owner/fushi",
            tag: "v0.3.0",
            commit: NEW,
            sha256: "c".repeat(64),
            message: "",
            date: "",
            downloadedAt: new Date(T0 - 3_600_000).toISOString(),
            bytes: 1,
          }
        : undefined,
    pick: async () => {
      const skipped = o.skipped ?? [];
      if (o.none) return { kind: "none" as const, skipped };
      return o.refuse
        ? { kind: "refused" as const, a: o.refuse, skipped }
        : {
            kind: "ok" as const,
            a: { ok: true as const, tag: tag("v0.3.0"), direction: "up" as const },
            skipped,
          };
    },
    pin: async (_f: unknown, t: string) =>
      t === "v0.2.0"
        ? ({
            ok: false,
            tag: tag("v0.2.0", LIVE),
            code: "live",
            text: "v0.2.0 is already live.",
          } as Assessment)
        : ({ ok: true, tag: tag(t), direction: "up" } as Assessment),
    subjects: async () =>
      o.offline ? undefined : { lines: ["feat: question cards", "fix: a typo"], more: 0 },
  } as unknown as Releases;
  const up = new Upgrades({
    db,
    audit,
    home,
    appDir: app,
    live: { root: liveSlot, commit: LIVE, version: "v0.2.0", tag: "v0.2.0" },
    schema: () => ({ code: 19, floor: 18 }),
    releases: () => releases,
    prepare: async (t: string) => {
      prepares.push(t);
      return prepared;
    },
    ...(o.stale ? { staleConfig: () => o.stale } : {}),
    ...(o.configPending ? { configPending: () => o.configPending } : {}),
    sessions: {
      running: () => running,
      setStartHold: (r) => holds.push(r),
    },
    starter: { holdReleased: () => released.push("starter"), setupRunning: () => false },
    scheduler: { holdReleased: () => released.push("scheduler") },
    owner,
    out,
    ownerId: () => "lark:owner",
    restart: (refs) => restarts.push(refs),
    daemon: () => ({ state: "running", startedAt: new Date(T0 - 3 * 86_400_000) }),
    onTrial: () => trial,
    logDir: join(home, "logs", "upgrade"),
    now,
    setInterval: () => 1,
    clearInterval: () => {},
    newId: () => "u7",
  });
  const texts = () => sent.flatMap((m) => (m.form === "text" ? [m.text] : []));
  const cards = () => sent.flatMap((m) => (m.form === "approval" ? [m] : []));
  const ask = async (args: string[] = []) => {
    const line = await up.command(args, "lark:owner");
    await up.settled();
    return line;
  };
  return {
    calls,
    failing,
    owner,
    prepares,
    home,
    app,
    db,
    clock,
    up,
    sent,
    edits,
    running,
    holds,
    released,
    restarts,
    texts,
    cards,
    ask,
    setTrial: (v: boolean) => {
      trial = v;
    },
    turn: (label: string, profile: RunningTurn["profile"] = "coding"): RunningTurn => ({
      sessionId: `s-${label}`,
      profile,
      chatId: "lark:dm",
      label,
      turn: true,
      since: clock.t - 38 * 60_000,
      step: "Bash pnpm test",
      waiting: false,
      background: 0,
    }),
  };
}

describe("upgrades: /fushi upgrade", () => {
  it("journey a: checks first, then the card; [Upgrade when idle] with nothing running switches at once", async () => {
    const w = world();
    assert.equal(await w.ask(), "Checking for a new version…");
    const card = w.cards()[0];
    assert.ok(card && card.form === "approval");
    assert.equal(card.title, "Upgrade FUSHI: v0.2.0 → v0.3.0");
    assert.deepEqual(
      card.buttons.map((b) => b.choice),
      ["when_idle", "now", "cancel"],
    );
    assert.match(card.action, /feat: question cards/);
    assert.ok(card.reasons.some((r) => r === "Running now: nothing"));
    assert.ok(
      card.reasons.some((r) => /Schema: 1 migration \(20, expand\)\. v0\.2\.0 can still run on it\./.test(r)),
    );
    assert.equal(card.token.purpose, "upgrade");
    assert.equal(getUpgrade(w.db, "u7")?.state, "offered");
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readlinkSync(join(w.app, "next")), join(w.app, NEW.slice(0, 12)));
    const st = readState(w.home, "u7");
    assert.equal(st?.state, "switching");
    assert.deepEqual([st?.from.version, st?.to.version, st?.mode], ["v0.2.0", "v0.3.0", "idle"]);
    assert.deepEqual(w.restarts, [{ id: "u7" }]);
    assert.equal(getUpgrade(w.db, "u7")?.state, "switching");
    assert.match(JSON.stringify(w.edits.at(-1)), /Switching to v0\.3\.0 now\. Back in about a minute\./);
  });

  it("plain /fushi upgrade takes GitHub's latest Release when it passes; else the full scan answers", async () => {
    // The latest Release passed every check: the card, with no full scan.
    const quick = world({
      latest: { kind: "ok", a: { ok: true, tag: tag("v0.3.0"), direction: "up" }, moved: [] },
    });
    await quick.ask();
    assert.equal(quick.cards()[0]?.title, "Upgrade FUSHI: v0.2.0 → v0.3.0");
    assert.deepEqual(quick.calls, ["latest"]);
    // Refused (or none, or nothing newer): the full scan, and its reply, as before.
    const moved: Assessment = {
      ok: false,
      tag: tag("v0.3.0"),
      code: "needs_first",
      text: "v0.3.0 needs v0.2.5 first (its schema floor is 20; v0.2.0 knows 19). `/fushi upgrade v0.2.5`, then v0.3.0.",
    };
    const refused = world({ latest: { kind: "fallback", why: "refused" }, refuse: moved });
    await refused.ask();
    assert.deepEqual(refused.calls, ["latest", "fetch"]);
    assert.equal(refused.texts().at(-1), moved.ok ? "" : moved.text);
    // A pin never asks for the latest Release.
    const pinned = world();
    await pinned.ask(["v0.3.0"]);
    assert.deepEqual(pinned.calls, ["fetch"]);
    // GitHub unreachable while asking: the offline path at once, no second try.
    const away = world({
      latest: {
        kind: "fallback",
        why: "error",
        reason: "couldn't reach GitHub (ENOTFOUND)",
        unreachable: true,
      },
      offline: "kept",
    });
    await away.ask();
    assert.deepEqual(away.calls, ["latest"]);
    assert.equal(away.cards()[0]?.title, "GitHub can't be reached: install v0.3.0 anyway?");
  });

  it("journey b and Q3/Q4: the hold while a turn runs; the 15 min question; keep waiting; the switch at the turn's end", async () => {
    const w = world();
    w.running.push(w.turn("split the router"));
    await w.ask();
    assert.match(
      w.cards()[0]?.reasons[0] ?? "",
      /Running now: \(1\) coding "split the router" · 38 min · running Bash pnpm test/,
    );
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(w.holds, ["after the upgrade to v0.3.0"]);
    assert.equal(w.up.holdReason(), "after the upgrade to v0.3.0");
    assert.equal(getUpgrade(w.db, "u7")?.state, "draining");
    assert.equal(w.restarts.length, 0, "nothing interrupted");
    w.clock.t += DRAIN_DEADLINE_MS;
    await w.up.tick();
    assert.equal(getUpgrade(w.db, "u7")?.state, "asking");
    const q = w.cards().at(-1);
    assert.equal(q?.title, "Still waiting to upgrade");
    assert.deepEqual(
      q?.buttons.map((b) => b.choice),
      ["interrupt", "keep_waiting"],
    );
    w.up.click({ cardId: "u7:q", choice: "keep_waiting", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUpgrade(w.db, "u7")?.state, "draining");
    assert.match(JSON.stringify(w.edits.at(-1)), /Waiting\. I'll ask again at/);
    // The turn ends: the next tick finds it idle and switches.
    w.running.length = 0;
    await w.up.tick();
    assert.equal(getUpgrade(w.db, "u7")?.state, "switching");
    assert.equal(w.restarts.length, 1);
  });

  it("journey b 3′: a held turn or brief gets a card with [Upgrade now] [Cancel upgrade]; now switches", async () => {
    const w = world();
    w.running.push(w.turn("split the router"));
    await w.ask();
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    await w.up.heldBrief("B9");
    const card = w.cards().at(-1);
    assert.equal(card?.title, "Waiting for the upgrade to v0.3.0");
    assert.match(
      card?.action ?? "",
      /^Brief B9 approved\. It starts after the upgrade\. The upgrade is waiting for 1 turn/,
    );
    assert.deepEqual(
      card?.buttons.map((b) => [b.label, b.choice]),
      [
        ["Upgrade now", "now"],
        ["Cancel upgrade", "cancel"],
      ],
    );
    assert.equal(card?.token.refId, "u7:held");
    w.up.click({ cardId: "u7:held", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUpgrade(w.db, "u7")?.state, "switching");
  });

  it("the switch ends the held notices: edited to its line with no buttons, their taps refused or answered", async () => {
    const w = world();
    w.running.push(w.turn("split the router"));
    await w.ask();
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    await w.up.heldBrief("B9");
    await w.up.held("coding split the router");
    const notices = w.cards().filter((c) => c.token.refId === "u7:held");
    assert.equal(notices.length, 2);
    // Idle: the switch.
    w.running.length = 0;
    await w.up.tick();
    assert.equal(getUpgrade(w.db, "u7")?.state, "switching");
    const ended = w.edits.flatMap((m) => (m.form === "approval" && m.token.refId === "u7:held" ? [m] : []));
    assert.deepEqual(
      ended.map((m) => [m.buttons.length, m.resolved, m.outcome]),
      [
        [0, "Switching to v0.3.0 now. Back in about a minute.", "approved"],
        [0, "Switching to v0.3.0 now. Back in about a minute.", "approved"],
      ],
    );
    // A tap on a notice as it was (a client showing the old card): its token no longer redeems.
    for (const n of notices) {
      const r = redeemCardAction(
        w.db,
        {
          type: "card_action",
          chatId: "lark:dm",
          messageId: getCardToken(w.db, n.token.nonce)?.messageId as string,
          actorId: "lark:owner",
          tenantId: "t",
          value: { ...n.token, choice: "cancel" },
        } as unknown as CardActionEvent,
        new Date(w.clock.t),
      );
      assert.deepEqual(r, { ok: false, reason: "expired" });
    }
    // One that got through before the switch changes nothing, and says so.
    w.up.click({ cardId: "u7:held", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.restarts.length, 1, "switched once");
    assert.equal(
      w.texts().at(-1),
      "That notice's upgrade to v0.3.0 isn't waiting any more, so nothing changed.",
    );
  });

  it("a card the platform refuses, or whose send throws, is audited card_failed like the other cards", async () => {
    const failed = (x: ReturnType<typeof world>) =>
      (
        x.db
          .prepare(
            "SELECT actor, reason, refs FROM audit WHERE kind = 'upgrade.card' AND decision = 'card_failed'",
          )
          .all() as Array<{ actor: string; reason: string | null; refs: string }>
      ).map((r) => [r.actor, r.reason, JSON.parse(r.refs)]);
    const w = world();
    w.failing.sends = true;
    await w.ask();
    w.failing.sends = false;
    assert.deepEqual(failed(w), [["fushid", null, { id: "u7", cardId: "u7" }]]);
    // A held notice whose send throws: audited, and the throw still reaches the caller.
    const v = world();
    v.running.push(v.turn("split the router"));
    await v.ask();
    v.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    v.owner.sendCard = async () => {
      throw new Error("send blew up");
    };
    await assert.rejects(v.up.heldBrief("B9"), /send blew up/);
    assert.deepEqual(failed(v), [["fushid", "send blew up", { id: "u7", cardId: "u7:held" }]]);
  });

  it("Q4: unanswered for 2 hours after the first question, it cancels itself and releases the hold", async () => {
    const w = world();
    w.running.push(w.turn("split the router"));
    await w.ask();
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 8; i++) {
      w.clock.t += DRAIN_DEADLINE_MS;
      await w.up.tick();
    }
    assert.equal(
      w.cards().filter((c) => c.title === "Still waiting to upgrade").length,
      8,
      "asked every 15 min",
    );
    assert.equal(getUpgrade(w.db, "u7")?.state, "asking");
    w.clock.t += UNANSWERED_CAP_MS - 8 * DRAIN_DEADLINE_MS + DRAIN_DEADLINE_MS;
    await w.up.tick();
    assert.equal(getUpgrade(w.db, "u7")?.state, "cancelled");
    assert.equal(getUpgrade(w.db, "u7")?.reason, "unanswered");
    assert.deepEqual(w.holds.at(-1), undefined);
    assert.deepEqual(w.released, ["starter", "scheduler"]);
    assert.match(
      w.texts().at(-1) ?? "",
      /^No answer for 2 hours, so I cancelled the upgrade to v0\.3\.0; v0\.2\.0 stays live\./,
    );
    assert.equal(w.restarts.length, 0, "never interrupted without a tap");
  });

  it("the switch writes state.json before next; with next already there (or the deploy lock held) nothing changes", async () => {
    const w = world();
    await w.ask();
    mkdirSync(join(w.app, ".deploy.lock"), { recursive: true });
    writeFileSync(join(w.app, ".deploy.lock", "pid"), String(process.pid));
    w.up.click({ cardId: "u7", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUpgrade(w.db, "u7")?.state, "failed");
    assert.match(getUpgrade(w.db, "u7")?.reason ?? "", /holds the lock/);
    assert.equal(linkTarget(w.app, "next"), undefined);
    assert.equal(w.restarts.length, 0);
    assert.equal(readState(w.home, "u7"), undefined, "no state.json for a switch that never began");
    // The order: when next can't be written, the state.json already written is closed, reported.
    const w2 = world();
    await w2.ask();
    symlinkSync(join(w2.app, "elsewhere"), join(w2.app, "next"));
    w2.up.click({ cardId: "u7", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUpgrade(w2.db, "u7")?.state, "failed");
    assert.equal(
      readlinkSync(join(w2.app, "next")),
      join(w2.app, "elsewhere"),
      "someone else's next left alone",
    );
    assert.equal(w2.restarts.length, 0);
    // The prepared slot pruned before the tap: refused, no next pointing at a missing folder.
    const w3 = world();
    await w3.ask();
    rmSync(join(w3.app, NEW.slice(0, 12)), { recursive: true });
    w3.up.click({ cardId: "u7", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(getUpgrade(w3.db, "u7")?.reason ?? "", /the prepared slot is gone/);
    assert.equal(linkTarget(w3.app, "next"), undefined);
  });

  it("journey c: [Upgrade now] interrupts what runs; the switch names the turns", async () => {
    const w = world();
    w.running.push(w.turn("split the router"), w.turn("", "owner"));
    await w.ask();
    w.up.click({ cardId: "u7", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    const st = readState(w.home, "u7");
    assert.equal(st?.mode, "now");
    assert.equal(st?.interrupted?.length, 2);
    assert.match(
      JSON.stringify(w.edits.at(-1)),
      /Upgrading now\. 2 turns are interrupted and resume after the switch\./,
    );
  });

  it("journeys i and m: cancel releases the hold; twice is joined or refused; too late once switching", async () => {
    const w = world();
    assert.equal(await w.ask(["cancel"]), "No upgrade is waiting.");
    w.running.push(w.turn("x"));
    await w.ask();
    assert.equal(await w.ask(), "An upgrade to v0.3.0 is waiting for your answer (the card above).");
    assert.equal(
      await w.ask(["v0.4.0"]),
      "An upgrade to v0.3.0 is open. Cancel it first (`/fushi upgrade cancel`).",
    );
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(await w.ask(), /^Already upgrading to v0\.3\.0: waiting for 1 turn/);
    assert.match(await w.ask(["cancel"]), /^Cancelled at \d\d:\d\d\. v0\.2\.0 stays live\.$/);
    assert.deepEqual(w.released, ["starter", "scheduler"]);
    assert.equal(openUpgrade(w.db), undefined);
  });

  it("tags only; a refused check stops before any card, and nothing changes", async () => {
    const w = world({
      prepare: {
        ok: false,
        step: "check",
        reason: "its config check refused the live config: `sessions.maxCodingTurns: at most 3`.",
      },
    });
    assert.match(await w.ask(["main"]), /^Only release tags can be installed/);
    assert.match(await w.ask(["5d2e8a1"]), /^Only release tags can be installed/);
    assert.equal(await w.ask(["v0.2.0"]), "v0.2.0 is already live.");
    assert.equal(await w.ask(["v0.4.0"]), "Checking v0.4.0…");
    assert.match(
      w.texts().at(-1) ?? "",
      /^v0\.4\.0 can't go live: its config check refused the live config.*Nothing changed; v0\.2\.0 stays live\. Fix it, then `\/fushi upgrade` again\. Log: /,
    );
    assert.equal(w.cards().length, 0);
    assert.equal(getUpgrade(w.db, "u7")?.state, "refused");
    assert.equal(linkTarget(w.app, "next"), undefined);
  });

  it("the card expires after 24 hours; the kill switch cancels an upgrade waiting", async () => {
    const w = world();
    await w.ask();
    w.clock.t += CARD_EXPIRY_MS;
    await w.up.tick();
    assert.equal(getUpgrade(w.db, "u7")?.state, "expired");
    const w2 = world();
    w2.running.push(w2.turn("x"));
    await w2.ask();
    w2.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    await w2.up.stopped();
    assert.equal(getUpgrade(w2.db, "u7")?.reason, "stopped");
    assert.match(w2.texts().at(-1) ?? "", /Upgrade to v0\.3\.0 cancelled: FUSHI was stopped\./);
  });

  it("newer releases a check refused are named on the card, at most 3 then +N more; none is silent", async () => {
    const off = (name: string): Assessment => ({
      ok: false,
      tag: tag(name, "c".repeat(40)),
      code: "not_main",
      text: `${name} (ccccccc) isn't on main. Only commits on main are installed.`,
    });
    const moved: Assessment = {
      ok: false,
      tag: tag("v0.6.0"),
      code: "moved",
      text: "v0.6.0 moved on GitHub (was 1111111, now 2222222). I won't install a moved tag: release a new version (v0.6.1).",
    };
    const w = world({ skipped: [moved, off("v0.5.0"), off("v0.4.0"), off("v0.3.5")] });
    await w.ask();
    const lines = (w.cards()[0]?.action ?? "").split("\n");
    assert.match(lines[0] ?? "", /^Live: v0\.2\.0 \(aaaaaaa\) · New: v0\.3\.0 \(bbbbbbb\)/);
    assert.deepEqual(lines.slice(1, 5), [
      "Newer, not offered: v0.6.0 moved on GitHub (was 1111111, now 2222222).",
      "Newer, not offered: v0.5.0 (ccccccc) isn't on main.",
      "Newer, not offered: v0.4.0 (ccccccc) isn't on main.",
      "+1 more",
    ]);
    // The card is rebuilt from the record on every edit: the lines stay.
    w.up.click({ cardId: "u7", choice: "cancel", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    const edited = w.edits.at(-1);
    assert.match(edited?.form === "approval" ? edited.action : "", /Newer, not offered: v0\.6\.0/);
    // Nothing skipped: no such line.
    const plain = world();
    await plain.ask();
    assert.doesNotMatch(plain.cards()[0]?.action ?? "", /Newer, not offered/);
  });

  it("a newer release withdrawn on GitHub, or with no published Release, is named on the card", async () => {
    const refused = (name: string, release: "prerelease" | undefined): Assessment => {
      const r = releaseRefusal(name, release) as NonNullable<ReturnType<typeof releaseRefusal>>;
      return { ok: false, tag: tag(name), code: r.code, text: r.text };
    };
    const w = world({ skipped: [refused("v0.3.2", undefined), refused("v0.3.1", "prerelease")] });
    await w.ask();
    assert.deepEqual((w.cards()[0]?.action ?? "").split("\n").slice(1, 3), [
      "Newer, not offered: v0.3.2 has no published GitHub Release.",
      "Newer, not offered: v0.3.1 was withdrawn on GitHub (marked pre-release).",
    ]);
    // The one asked for by name: the reply says why.
    const pinned = world({ refuse: refused("v0.3.1", "prerelease") });
    await pinned.ask();
    assert.equal(
      pinned.texts().at(-1),
      "v0.3.1 was withdrawn on GitHub (marked pre-release). It isn't installed while it's marked.",
    );
  });

  it("nothing above live to install: a newer tag off main is named, not 'the newest release'", async () => {
    const off = (name: string, c: string): Assessment => ({
      ok: false,
      tag: tag(name, c.repeat(40)),
      code: "not_main",
      text: `${name} (${c.repeat(7)}) isn't on main. Only commits on main are installed.`,
    });
    const w = world({ none: true, skipped: [off("v0.3.1", "d")] });
    await w.ask();
    assert.equal(
      w.texts().at(-1),
      "v0.3.1 (ddddddd) is newer but isn't on main. Only commits on main are installed; v0.2.0 stays live (checked just now).",
    );
    const two = world({ none: true, skipped: [off("v0.3.2", "e"), off("v0.3.1", "d")] });
    await two.ask();
    assert.equal(
      two.texts().at(-1),
      "v0.3.2 (eeeeeee) and v0.3.1 (ddddddd) are newer but aren't on main. Only commits on main are installed; v0.2.0 stays live (checked just now).",
    );
    const none = world({ none: true });
    await none.ask();
    assert.equal(none.texts().at(-1), "v0.2.0 is live and is the newest release (checked just now).");
    // A refused newest release still names the newer tags off main above it.
    const refused = world({
      refuse: {
        ok: false,
        tag: tag("v0.3.0"),
        code: "pre_floor",
        text: "v0.3.0 predates schema floors and can't run on this registry. Going back to it means a restore.",
      },
      skipped: [off("v0.3.1", "d")],
    });
    await refused.ask();
    assert.equal(
      refused.texts().at(-1),
      "v0.3.0 predates schema floors and can't run on this registry. Going back to it means a restore.\nNewer, not offered: v0.3.1 (ddddddd) isn't on main.",
    );
    assert.equal(refused.cards().length, 0);
  });

  it("status: the version, uptime and the newest release, with no fetch", async () => {
    const w = world();
    assert.match(await w.up.status(), /^FUSHI v0\.2\.0 \(aaaaaaa\) · up 3 d · running · v0\.3\.0 available/);
  });
});

describe("upgrades: /fushi status names newer releases (the last scan, no request)", () => {
  const off = (name: string, c: string): Assessment => ({
    ok: false,
    tag: tag(name, c.repeat(40)),
    code: "not_main",
    text: `${name} (${c.repeat(7)}) isn't on main. Only commits on main are installed.`,
  });
  const checked = /\(checked \d\d:\d\d\)/.source;

  it("a release to offer, and a newer tag off main named but not offered", async () => {
    const w = world({ skipped: [off("v0.3.1", "d")] });
    const line = await w.up.status();
    assert.match(
      line,
      new RegExp(
        `· v0\\.3\\.0 available ${checked} · \`/fushi upgrade\` · v0\\.3\\.1 \\(ddddddd\\) is newer but isn't on main: not offered$`,
      ),
    );
    assert.deepEqual(w.calls, [], "status makes no request");
    const rc = w.up.releaseCheck();
    assert.equal(rc?.available, "v0.3.0");
    assert.deepEqual(rc?.notOnMain, [{ tag: "v0.3.1", commit: "ddddddd" }]);
    assert.equal(rc?.checkedAt, new Date(T0 - 60 * 60_000).toISOString());
  });

  it("only tags off main above live: named, and nothing offered", async () => {
    const w = world({ none: true, skipped: [off("v0.3.2", "e"), off("v0.3.1", "d")] });
    const line = await w.up.status();
    assert.match(
      line,
      new RegExp(
        `· newest release ${checked} · v0\\.3\\.2 \\(eeeeeee\\) and v0\\.3\\.1 \\(ddddddd\\) are newer but aren't on main: not offered$`,
      ),
    );
    assert.doesNotMatch(line, /available|\/fushi upgrade/);
    assert.equal(w.up.releaseCheck()?.available, undefined);
  });

  it("a withdrawn or unpublished newest release isn't named; a schema floor is", async () => {
    for (const release of ["prerelease", undefined] as const) {
      const r = releaseRefusal("v0.3.0", release);
      const w = world({
        refuse: { ok: false, tag: tag("v0.3.0"), ...(r as { code: "withdrawn"; text: string }) },
      });
      const line = await w.up.status();
      assert.match(line, new RegExp(`· newest release ${checked}$`), line);
      assert.equal(w.up.releaseCheck()?.refused, undefined);
    }
    const floor = world({
      refuse: {
        ok: false,
        tag: tag("v0.3.0"),
        code: "needs_first",
        text: "v0.3.0 needs v0.2.5 first (its schema floor is 20; v0.2.0 knows 19). `/fushi upgrade v0.2.5`, then v0.3.0.",
      },
    });
    assert.match(
      await floor.up.status(),
      new RegExp(
        `· v0\\.3\\.0 needs v0\\.2\\.5 first \\(its schema floor is 20; v0\\.2\\.0 knows 19\\) ${checked}$`,
      ),
    );
    // A withdrawn release newer than the one offered isn't named either.
    const newerWithdrawn = world({
      skipped: [
        {
          ok: false,
          tag: tag("v0.4.0"),
          ...(releaseRefusal("v0.4.0", "prerelease") as { code: "withdrawn"; text: string }),
        },
      ],
    });
    assert.match(
      await newerWithdrawn.up.status(),
      new RegExp(`v0\\.3\\.0 available ${checked} · \`/fushi upgrade\`$`),
    );
  });

  it("the hourly scan refreshes the check daemon.status reports; at most one scan an hour", async () => {
    const w = world({ skipped: [off("v0.3.1", "d")] });
    assert.equal(w.up.releaseCheck(), undefined, "nothing before the first scan");
    await w.up.tick();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(w.calls, ["fetch"]);
    assert.equal(w.up.releaseCheck()?.available, "v0.3.0");
    w.clock.t += 59 * 60_000;
    await w.up.tick();
    assert.deepEqual(w.calls, ["fetch"], "no second scan within the hour");
    w.clock.t += 60_000;
    await w.up.tick();
    assert.deepEqual(w.calls, ["fetch", "fetch"]);
    const st = daemonStatus({
      serverVersion: "0.2.0",
      persona: "fushi",
      startedAt: new Date(T0),
      db: w.db,
      snapshot: () => ({ limited: false, adapters: [] }),
      releaseCheck: () => w.up.releaseCheck(),
    });
    assert.deepEqual(st.releaseCheck, {
      checkedAt: new Date(T0 - 60 * 60_000).toISOString(),
      available: "v0.3.0",
      notOnMain: [{ tag: "v0.3.1", commit: "ddddddd" }],
    });
  });

  it("fushi status prints the check: what to install, why not, the tags off main", () => {
    const now = new Date(T0);
    const at = new Date(T0 - 60 * 60_000).toISOString();
    assert.deepEqual(releaseLines({ notOnMain: [] }, now), [], "before the first scan: nothing");
    const lines = releaseLines(
      { checkedAt: at, available: "v0.3.0", notOnMain: [{ tag: "v0.3.1", commit: "ddddddd" }] },
      now,
    );
    assert.match(
      lines[0] ?? "",
      /^Release v0\.3\.0 is available \(checked \d\d:\d\d\): \/fushi upgrade in our DM$/,
    );
    assert.equal(lines[1], "Not offered: v0.3.1 (ddddddd) is newer but isn't on main");
    assert.match(releaseLines({ checkedAt: at, notOnMain: [] }, now)[0] ?? "", /^No newer release \(checked/);
    assert.match(
      releaseLines({ checkedAt: at, refused: "v0.3.0 needs v0.2.5 first", notOnMain: [] }, now)[0] ?? "",
      /^Newest release not installable \(checked \d\d:\d\d\): v0\.3\.0 needs v0\.2\.5 first$/,
    );
  });
});

describe("upgrades: GitHub unreachable (journey l)", () => {
  it("l 2′: a download kept here gets its own card; [Install v0.3.0 anyway] prepares it, then the usual card", async () => {
    const w = world({ offline: "kept" });
    sightTag(w.db, "v0.3.0", NEW, new Date(T0 - 2 * 3_600_000));
    assert.equal(await w.ask(), "Checking for a new version…");
    assert.deepEqual(w.prepares, [], "nothing prepared before the tap");
    const card = w.cards()[0];
    assert.ok(card && card.form === "approval");
    assert.equal(card.title, "GitHub can't be reached: install v0.3.0 anyway?");
    assert.deepEqual(
      card.buttons.map((b) => [b.label, b.choice]),
      [
        ["Install v0.3.0 anyway", "install_anyway"],
        ["Cancel", "cancel"],
      ],
    );
    // One-use tokens, as on the other upgrade cards: the first tap redeems it, a second is refused.
    assert.equal(card.token.purpose, "upgrade");
    const tap = (choice: string) =>
      redeemCardAction(
        w.db,
        {
          type: "card_action",
          chatId: "lark:dm",
          messageId: getUpgrade(w.db, "u7")?.cardMessageId as string,
          actorId: "lark:owner",
          tenantId: "t",
          value: { ...card.token, choice },
        } as unknown as CardActionEvent,
        new Date(T0),
      );
    assert.equal(tap("when_idle").ok ? "ok" : "refused", "refused", "only its own two choices");
    assert.match(card.action, /^Couldn't reach GitHub just now \(could not resolve host\)\./);
    assert.match(
      card.action,
      /v0\.3\.0 \(bbbbbbb\) is downloaded here: first seen \d{4}-\d\d-\d\d \d\d:\d\d, downloaded \d{4}-\d\d-\d\d \d\d:\d\d\./,
    );
    const row = getUpgrade(w.db, "u7");
    assert.deepEqual([row?.state, row?.step, row?.slot], ["offered", "offline", undefined]);
    // [Upgrade now] isn't on this card; a tap of it anyway changes nothing.
    w.up.click({ cardId: "u7", choice: "now", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.restarts.length, 0);
    assert.equal(tap("install_anyway").ok, true);
    assert.deepEqual(tap("install_anyway"), { ok: false, reason: "already-used" });
    w.up.click({ cardId: "u7", choice: "install_anyway", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    await w.up.settled();
    assert.deepEqual(w.prepares, ["v0.3.0"]);
    assert.match(JSON.stringify(w.edits[0]), /Installing v0\.3\.0 from the kept download…/);
    const confirm = w.cards().at(-1);
    assert.equal(confirm?.title, "Upgrade FUSHI: v0.2.0 → v0.3.0");
    assert.deepEqual(
      confirm?.buttons.map((b) => b.choice),
      ["when_idle", "now", "cancel"],
    );
    assert.match(confirm?.action ?? "", /Changes: GitHub couldn't list them just now\./);
    assert.equal(getUpgrade(w.db, "u7")?.state, "offered");
    // The offline card's tap again: the row moved on, so nothing.
    w.up.click({ cardId: "u7", choice: "install_anyway", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    await w.up.settled();
    assert.deepEqual(w.prepares, ["v0.3.0"]);
  });

  it("l 2′: [Cancel] on the offline card cancels; nothing was prepared", async () => {
    const w = world({ offline: "kept" });
    await w.ask();
    w.up.click({ cardId: "u7", choice: "cancel", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUpgrade(w.db, "u7")?.state, "cancelled");
    assert.deepEqual(w.prepares, []);
    assert.match(JSON.stringify(w.edits.at(-1)), /GitHub can't be reached.*Cancelled at/);
  });

  it("l 2: nothing newer kept here: it says GitHub is unreachable, and nothing changes", async () => {
    const w = world({ offline: "nothing" });
    await w.ask();
    assert.equal(w.cards().length, 0);
    assert.deepEqual(w.prepares, []);
    assert.equal(
      w.texts().at(-1),
      "Couldn't reach GitHub just now (could not resolve host), and no newer release is downloaded here. v0.2.0 stays live; `/fushi upgrade` again once GitHub is back.",
    );
    assert.equal(getUpgrade(w.db, "u7")?.state, "refused");
    const pinned = world({ offline: "nothing" });
    await pinned.ask(["v0.4.0"]);
    assert.match(
      pinned.texts().at(-1) ?? "",
      /^Couldn't reach GitHub just now \(could not resolve host\), and v0\.4\.0 isn't downloaded here, so it can't be installed now\./,
    );
  });

  it("a config that still names upgrade.repo gets one line, and the upgrade goes on", async () => {
    const w = world({ stale: "Note: `upgrade.repo` in config.yaml isn't used any more." });
    assert.equal(await w.ask(), "Checking for a new version…");
    assert.equal(w.texts()[0], "Note: `upgrade.repo` in config.yaml isn't used any more.");
    assert.equal(w.cards().length, 1);
  });
});

describe("upgrades: the reports at start (§2.7)", () => {
  const state = (w: ReturnType<typeof world>, patch: Partial<UpgradeState>) => {
    w.db
      .prepare(
        "INSERT INTO upgrades (upgrade_id, from_commit, from_version, to_tag, to_commit, state, requested_at, slot) VALUES ('u7', ?, 'v0.2.0', 'v0.3.0', ?, 'switching', ?, ?)",
      )
      .run(LIVE, NEW, new Date(T0).toISOString(), join(w.app, NEW.slice(0, 12)));
    writeState(w.home, {
      id: "u7",
      state: "switching",
      from: { commit: LIVE, version: "v0.2.0" },
      to: { tag: "v0.3.0", commit: NEW, version: "v0.3.0", slot: join(w.app, NEW.slice(0, 12)) },
      direction: "up",
      mode: "idle",
      switchedAt: new Date(T0 - 4 * 60_000).toISOString(),
      ...patch,
    });
  };

  it("journey f: the old version reports the trial that didn't confirm, once", async () => {
    const w = world();
    state(w, { state: "not_confirmed", reason: "the chat didn't connect within 3 min" });
    await w.up.atStart();
    await w.up.connected();
    assert.match(
      w.texts()[0] ?? "",
      /^v0\.3\.0 didn't confirm: the chat didn't connect within 3 min\. Still on v0\.2\.0 \(down 4 min\)\. Log: .*fushid\.err\.log from \d\d:\d\d\.$/,
    );
    assert.equal(getUpgrade(w.db, "u7")?.state, "not_confirmed");
    assert.ok(readState(w.home, "u7")?.reportedAt);
    await w.up.atStart();
    await w.up.connected();
    assert.equal(w.texts().length, 1, "reported once");
  });

  it("journey f 2′: a trial whose start was refused says what failed, in owner words, with the log", async () => {
    const w = world();
    state(w, {});
    const newSlot = join(w.app, NEW.slice(0, 12));
    // Not a trial (its slot is current): nothing is recorded.
    assert.equal(
      recordFailedStart(
        { home: w.home, appDir: w.app, root: join(w.app, LIVE.slice(0, 12)), commit: LIVE },
        "refused",
        "x",
      ),
      false,
    );
    assert.equal(
      recordFailedStart(
        { home: w.home, appDir: w.app, root: newSlot, commit: NEW.slice(0, 12) },
        "refused",
        "the registry didn't open: this registry needs fushid ≥ v0.5.0 (schema floor 22).",
      ),
      true,
    );
    await w.up.atStart();
    await w.up.connected();
    const line = w.texts()[0] ?? "";
    assert.match(
      line,
      /^v0\.3\.0 didn't confirm: the new version refused to start: the registry didn't open: this registry needs fushid ≥ v0\.5\.0 \(schema floor 22\)\. Still on v0\.2\.0 \(down 4 min\)\. Log: .*\/logs\/fushid\.err\.log from \d\d:\d\d\.$/,
    );
    assert.doesNotMatch(line, /exit \d+/);
    // A start that threw says it crashed.
    const w2 = world();
    state(w2, {});
    recordFailedStart(
      { home: w2.home, appDir: w2.app, root: join(w2.app, NEW.slice(0, 12)), commit: NEW },
      "crashed",
      "Cannot find module 'zod'",
    );
    assert.equal(
      readState(w2.home, "u7")?.reason,
      "the new version crashed at start: Cannot find module 'zod'",
    );
  });

  it("reportedAt only once the line is out; a stuck switching row is closed at the connect (item 3, 6)", async () => {
    const w = world();
    state(w, { state: "not_confirmed", reason: "the chat didn't connect within 3 min" });
    w.failing.sends = true;
    await w.up.atStart();
    await w.up.connected();
    assert.equal(readState(w.home, "u7")?.reportedAt, undefined, "not delivered: owed to the next start");
    // A restore of a backup taken mid-switch: the row says switching, state.json is long reported.
    const w2 = world();
    state(w2, { reportedAt: new Date(T0).toISOString() });
    await w2.up.atStart();
    await w2.up.connected();
    assert.equal(getUpgrade(w2.db, "u7")?.state, "not_confirmed");
    assert.equal(openUpgrade(w2.db), undefined, "nothing blocks the next /fushi upgrade");
    assert.doesNotMatch(await w2.up.command(["cancel"], "lark:owner"), /Too late/);
  });

  it("a trial that promoted itself and died before recording it: the row is done at the next start", async () => {
    const w = world();
    state(w, { state: "trial" });
    // This start runs the new commit, not on trial (current is its slot).
    w.db.prepare("UPDATE upgrades SET to_commit = ? WHERE upgrade_id = 'u7'").run(LIVE);
    writeState(w.home, {
      ...(readState(w.home, "u7") as UpgradeState),
      to: { ...(readState(w.home, "u7") as UpgradeState).to, commit: LIVE },
    });
    await w.up.atStart();
    await w.up.connected();
    assert.equal(getUpgrade(w.db, "u7")?.state, "done");
    assert.ok(readState(w.home, "u7")?.reportedAt);
  });

  it("journey g3: a reboot before the trial started: it says so", async () => {
    const w = world();
    state(w, {});
    await w.up.atStart();
    await w.up.connected();
    assert.match(
      w.texts()[0] ?? "",
      /^The upgrade to v0\.3\.0 stopped before v0\.3\.0 started \(the machine restarted\)\. Still on v0\.2\.0\./,
    );
  });

  it("a crash or restart while draining cancels the upgrade at the next start", async () => {
    const w = world();
    w.db
      .prepare(
        "INSERT INTO upgrades (upgrade_id, from_commit, to_tag, state, requested_at) VALUES ('u7', ?, 'v0.3.0', 'draining', ?)",
      )
      .run(LIVE, new Date(T0).toISOString());
    await w.up.atStart();
    await w.up.connected();
    assert.equal(getUpgrade(w.db, "u7")?.state, "cancelled");
    assert.equal(
      w.texts()[0],
      "The upgrade to v0.3.0 was cancelled: FUSHI restarted. `/fushi upgrade` to try again.",
    );
  });

  it("the trial's promotion: the row done, the card and the DM line; the resume note names the upgrade", async () => {
    const w = world();
    state(w, { state: "promoted", downMs: 38_000, interrupted: ['coding "split the router"'] });
    await w.up.promoted(readState(w.home, "u7") as UpgradeState);
    assert.equal(getUpgrade(w.db, "u7")?.state, "done");
    assert.equal(
      w.texts()[0],
      'Live is now v0.3.0 (was v0.2.0; down 38 s). Resumed 1 interrupted turn: coding "split the router".',
    );
  });

  it("the resume note names an upgrade only for the restart the switch marked, once (§2.9)", async () => {
    const w = world();
    // The switch marks its own restart.
    await w.ask();
    w.up.click({ cardId: "u7", choice: "when_idle", by: "lark:owner" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readState(w.home, "u7")?.restart, "switch");
    // The shutdown that follows marks the controls card down for the upgrade (journey a 7).
    assert.equal(downForSwitch(w.home), "upgrade to v0.3.0");
    assert.equal(takeShutdownWhy(w.home, new Date(T0)), "an upgrade of FUSHI (v0.2.0 → v0.3.0)");
    assert.equal(downForSwitch(w.home), undefined, "the next start took the mark: its own restart is plain");
    // The trial promotes; a restart ten minutes later is a plain restart, not an upgrade.
    const st = readState(w.home, "u7") as UpgradeState;
    writeState(w.home, { ...st, state: "promoted", promotedAt: new Date(T0 + 60_000).toISOString() });
    assert.equal(takeShutdownWhy(w.home, new Date(T0 + 10 * 60_000)), undefined);
    // An unmarked state minutes old (the old code's one-hour window) names nothing.
    const { restart: _r, restartSeenAt: _s, ...unmarked } = st;
    writeState(w.home, { ...unmarked, state: "promoted" });
    assert.equal(takeShutdownWhy(w.home, new Date(T0 + 60_000)), undefined);
    // A trial giving up marks its restart too: the old version's note says so.
    writeState(w.home, { ...unmarked, state: "not_confirmed", restart: "gave_up" });
    assert.equal(
      takeShutdownWhy(w.home, new Date(T0)),
      "a restart of FUSHI after v0.3.0 didn't confirm (back on v0.2.0)",
    );
    assert.equal(takeShutdownWhy(w.home, new Date(T0)), undefined, "taken once");
  });
});

describe("an upgrade while a config change is on trial", () => {
  it("waits: no scan, no card, the reason said", async () => {
    const w = world({ configPending: "A config change is on trial. Try the upgrade after." });
    assert.equal(await w.ask([]), "A config change is on trial. Try the upgrade after.");
    assert.deepEqual(w.calls, []);
    assert.equal(w.cards().length, 0);
  });
});
