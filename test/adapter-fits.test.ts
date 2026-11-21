// Genericity §4.1.1 (PR 2): the adapter says what fits, and adds to core's detectors. Lark's `fits` at its
// exact limits (the card's 30 KB request body; a text always fits, as plain text past a post's 30 KB), the
// fake's simple ones, `post_to_group` refusing a post the platform wouldn't take (L8), the setup list split
// until each part fits under core's own 10-row cap (L9), and the union rule: an adapter's detectors add
// code lines and links to core's, and one that tries to take a detection away can't.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import fc from "fast-check";
import { FAKE_LIMITS, FakeAdapter, fakeFits } from "../src/adapters/fake/index.ts";
import {
  CARD_MAX_BYTES,
  cardBodyBytes,
  fitsLark,
  POST_MAX_BYTES,
  postContent,
  renderMessage,
} from "../src/adapters/lark/cards.ts";
import type { Capabilities, OutboundMessage, SetupListRow } from "../src/core/adapter/contract.ts";
import { SendRefused } from "../src/core/adapter/contract.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { SETUP_LIST_ROWS } from "../src/core/commands/index.ts";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import {
  type Db,
  insertEpisode,
  insertSession,
  openRegistry,
  setStopped,
} from "../src/core/registry/index.ts";
import {
  builtinIdentifiers,
  type ChatPort,
  type ChatSendOptions,
  checkGroupText,
  codeLine,
  fencedCodeLine,
  type PlatformChecks,
  POST_CARD_MAX_CHARS,
  POST_CARD_SECTIONS_MAX,
  postMessage,
  ReplyPath,
  SessionReads,
  type TurnInfo,
} from "../src/core/replychecks/index.ts";
import { heldLinks, stripLinkQueries } from "../src/core/replychecks/links.ts";
import { compose, type Fushid } from "../src/daemon/compose.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { settle } from "./support/clock.ts";
import { fakeAdapterModule, scriptedRuntimeModule } from "./support/fake-modules.ts";
import { migratedRegistry } from "./support/registry.ts";

const stickerKey = (ref: string) => ref.replace(/^lark:/, "");
const openIdOf = () => undefined;
const lark = (m: OutboundMessage) => fitsLark(m, stickerKey, openIdOf);

/** A details card: `full` sections of 4,000 `x` (a Lark card field's most), then one of `last`. */
function card(full: number, last: number): OutboundMessage {
  return {
    form: "details",
    title: "T",
    summary: "S",
    sections: [
      ...Array.from({ length: full }, (_, i) => ({ title: `s${i}`, body: "x".repeat(4_000) })),
      { title: "last", body: "x".repeat(last) },
    ],
  };
}

describe("Lark `fits`: today's exact limits", () => {
  it("a card fits up to a 30 KB request body exactly, and the byte after it is refused, as `send` refuses it", () => {
    let full = 0;
    while (lark(card(full, 4_000)).ok) full++;
    // The largest last section that fits: its request body is exactly CARD_MAX_BYTES.
    let lo = 0;
    let hi = 4_000;
    assert.ok(lark(card(full, lo)).ok);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (lark(card(full, mid)).ok) lo = mid;
      else hi = mid - 1;
    }
    const at = renderMessage(card(full, lo), stickerKey, openIdOf);
    assert.equal(at.msgType, "interactive");
    assert.equal(cardBodyBytes(at.content), CARD_MAX_BYTES);
    assert.equal(CARD_MAX_BYTES, 30 * 1024);
    const over = lark(card(full, lo + 1));
    assert.ok(
      !over.ok && /31 KB as Lark takes it, over its 30 KB limit/.test(over.reason),
      JSON.stringify(over),
    );
    // The send's refusal is the same one.
    assert.throws(
      () => renderMessage(card(full, lo + 1), stickerKey, openIdOf),
      (e: unknown) => e instanceof SendRefused && !over.ok && e.message === over.reason,
    );
  });

  it("a text always fits: a post up to 30 KB, then the same words as a plain text message", () => {
    const n = 40_000;
    const text: OutboundMessage = { form: "text", text: "y".repeat(n) };
    assert.ok(Buffer.byteLength(postContent("y".repeat(n)), "utf8") > POST_MAX_BYTES);
    assert.deepEqual(lark(text), { ok: true });
    assert.equal(renderMessage(text, stickerKey, openIdOf).msgType, "text");
    assert.deepEqual(lark({ form: "react", on: "lark:om_1", emoji: "thanks" }), { ok: true });
    assert.deepEqual(lark({ form: "ack", on: "lark:om_1", signal: "seen" }), { ok: true });
  });

  it("a post card at core's 3,000-character cap fits, in the worst characters: L8 refuses no post it took before", () => {
    for (const ch of ["<", '"', "界", "\u0001", "\\"]) {
      const per = Math.floor(POST_CARD_MAX_CHARS / 22);
      const fill = ch.repeat(per);
      const built = postMessage({
        title: fill,
        summary: fill,
        sections: Array.from({ length: POST_CARD_SECTIONS_MAX }, () => ({ title: fill, body: fill })),
      });
      assert.ok(built.ok);
      assert.deepEqual(lark(built.message), { ok: true }, JSON.stringify(ch));
      const one = postMessage({ title: "T", summary: ch.repeat(POST_CARD_MAX_CHARS - 1) });
      assert.ok(one.ok);
      assert.deepEqual(lark(one.message), { ok: true }, JSON.stringify(ch));
    }
  });

  it("ten setup rows of long names fit with a part's numbering at its widest: L9 splits no list as before", () => {
    const row = (n: number): SetupListRow => ({
      group: {
        chatId: `lark:oc_${n}`,
        name: `${"A very long group name that goes on ".repeat(6)}${n}`,
        memberCount: 40 + n,
        outsideMembers: 3,
        otherBotCount: 2,
        botMembers: [],
        addedByName: "Someone With A Long Name",
      },
      suggestedKind: "oncall",
      suggestedWhy: 'the name says "oncall"',
      warning: "3 members are from outside your organisation. Leave group suggested.",
      token: { purpose: "setup", refId: `lark:oc_${n}`, hash: "a".repeat(64), nonce: "0".repeat(32) },
      buttons: [
        { label: "Allow as oncall", choice: "allow_oncall", style: "primary" },
        { label: "Allow as team", choice: "allow_team" },
        { label: "Ignore", choice: "ignore" },
        { label: "Leave group", choice: "leave", style: "danger" },
      ],
    });
    const rows = Array.from({ length: SETUP_LIST_ROWS }, (_, i) => row(i + 1));
    assert.deepEqual(lark({ form: "setup_list", rows, part: { index: 999, of: 999 } }), { ok: true });
  });
});

describe("fake `fits`: simple limits", () => {
  const limits = { textChars: 10, cardChars: 200, buttons: 2 };
  it("a text, a card's characters and its buttons, each at the limit and one past it", () => {
    assert.deepEqual(fakeFits({ form: "text", text: "x".repeat(10) }, limits), { ok: true });
    assert.equal(fakeFits({ form: "text", text: "x".repeat(11) }, limits).ok, false);
    const details = (n: number): OutboundMessage => ({
      form: "details",
      title: "",
      summary: "x".repeat(n),
      sections: [],
    });
    const base = JSON.stringify(details(0)).length;
    assert.deepEqual(fakeFits(details(200 - base), limits), { ok: true });
    assert.equal(fakeFits(details(201 - base), limits).ok, false);
    const token = { purpose: "check" as const, refId: "r", hash: "h", nonce: "n" };
    const buttons = (n: number): OutboundMessage => ({
      form: "check",
      text: "t",
      token,
      buttons: Array.from({ length: n }, (_, i) => ({ label: `${i}`, choice: `${i}` })),
    });
    assert.deepEqual(fakeFits(buttons(2), limits), { ok: true });
    assert.match(String((fakeFits(buttons(3), limits) as { reason: string }).reason), /3 buttons/);
    assert.ok(FAKE_LIMITS.textChars > 10_000, "the default limits change no other test");
  });
});

// ─── the reply path ──────────────────────────────────────────────────────────

const NOW = new Date("2026-11-12T10:00:00.000Z");
const DM = "fake:dm";
const GROUP = "fake:group";

const CAPS: Capabilities = {
  threads: true,
  quoteReply: true,
  mentions: true,
  cards: true,
  cardButtons: true,
  editInPlace: { minIntervalMs: 0, maxEdits: 3 },
  reactions: true,
  stickers: false,
  askerOnly: false,
  membershipLookup: true,
  botMenu: false,
  topNotice: false,
  pins: false,
  historyRead: true,
  dmByPersonId: true,
  progressCards: false,
  attachmentRead: false,
};

class Port implements ChatPort {
  readonly sent: Array<{ chatId: string; message: OutboundMessage; o: ChatSendOptions }> = [];
  capabilities(): Capabilities {
    return CAPS;
  }
  async send(chatId: string, message: OutboundMessage, o: ChatSendOptions) {
    this.sent.push({ chatId, message, o });
    return { ok: true as const, messageId: `fake:om_s${this.sent.length}` };
  }
  async edit() {
    return true;
  }
}

function tempDb(): Db {
  const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-fits-")), "registry", "fushi.sqlite"));
  setStopped(db, false, "console", NOW);
  return db;
}

function pathWith(platform: PlatformChecks | undefined, o: Partial<TurnInfo> = {}) {
  const db = tempDb();
  const profile = o.profile ?? "owner";
  const chatId = profile === "group" ? GROUP : DM;
  insertEpisode(db, { episodeId: "e1", chatId, at: NOW });
  insertSession(db, {
    sessionId: "s1",
    chatId,
    episodeId: "e1",
    profile,
    model: "m",
    cwd: "/",
    dial: "relaxed",
    at: NOW,
  });
  const port = new Port();
  const path = new ReplyPath({
    db,
    chat: () => port,
    ...(platform ? { platform: () => platform } : {}),
    reads: new SessionReads({ db, minChars: () => 8 }),
    config: () => PersonaConfig.parse({}).replies,
    secrets: () => [],
    identifiers: () => builtinIdentifiers(["fake"]),
    audit: new AuditLog(db, { now: () => NOW }),
    groups: () => [{ chatId: GROUP, name: "Team", kind: "team" }],
    now: () => NOW,
  });
  const turn = path.turn({
    sessionId: "s1",
    episodeId: "e1",
    chatId,
    profile,
    dial: "relaxed",
    voiceOff: false,
    replyTo: "fake:om_q",
    ...(profile === "group" ? { asker: "fake:alice" } : {}),
    ownerInstruction: profile !== "group",
    question: false,
    ...o,
  });
  return { port, turn };
}

const fakePlatform = (o: ConstructorParameters<typeof FakeAdapter>[0] extends infer T ? Partial<T> : never) =>
  new FakeAdapter({ store: new RegistryAdapterStore(tempDb()), sink: () => {}, ...o });

describe("post_to_group asks the adapter whether the post fits (L8)", () => {
  it("a card or a text the platform wouldn't take is refused before sending, never cut, and costs no rewrite", async () => {
    const { port, turn } = pathWith(fakePlatform({ limits: { cardChars: 300, textChars: 20 } }));
    const big = await turn.post({ group: "Team", title: "Status", summary: "x".repeat(400) });
    assert.ok(
      !big.ok && /doesn't fit the chat platform \(the card has \d+ characters/.test(big.reason),
      JSON.stringify(big),
    );
    const long = await turn.post({ group: "Team", text: "y".repeat(21) });
    assert.ok(!long.ok && /doesn't fit the chat platform/.test(long.reason));
    assert.equal(port.sent.length, 0);
    // Not a blocked post: the next one that fits goes out.
    const ok = await turn.post({ group: "Team", text: "Deploy rolled back." });
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.deepEqual(port.sent[0]?.message, { form: "text", text: "Deploy rolled back." });
  });

  it("core's 3,000-character cap still applies where the platform would take more", async () => {
    const { port, turn } = pathWith(fakePlatform({}));
    const r = await turn.post({ group: "Team", title: "T", summary: "x".repeat(POST_CARD_MAX_CHARS) });
    assert.ok(!r.ok && /at most 3000/.test(r.reason));
    assert.equal(port.sent.length, 0);
  });
});

// ─── the union rule ──────────────────────────────────────────────────────────

const textOf = (m: OutboundMessage | undefined) => (m?.form === "text" ? m.text : undefined);

/** An adapter that tries to take every detection away: nothing, numbers that aren't lines, strings not in the text. */
const HOSTILE: PlatformChecks = {
  fits: () => ({ ok: true }),
  extraCodeLines: () => [0, -1, 999, 1.5, Number.NaN],
  extraLinks: () => ["", "not in the text", "https://elsewhere.example/?q=1"],
};
const SILENT: PlatformChecks = { fits: () => ({ ok: true }), extraCodeLines: () => [], extraLinks: () => [] };

/** A renderer that shows `$ ` lines as code and links `intra/<path>` (neither of which core's detectors see). */
const ADDING: PlatformChecks = {
  fits: () => ({ ok: true }),
  extraCodeLines: (t) => t.split("\n").flatMap((l, i) => (l.startsWith("$ ") ? [i + 1] : [])),
  extraLinks: (t) => t.match(/\bintra\/\S+/g) ?? [],
};

const ctx = {
  read: () => false,
  overlapLines: 3,
  overlapMinChars: 8,
  identifiers: [],
  secrets: [],
};

describe("the union rule: an adapter's detectors only add", () => {
  it("an adapter can't take core's code line away; one it adds holds the reply too", () => {
    const fence = "It retries:\n```go\nfor {}\n```";
    for (const p of [HOSTILE, SILENT, ADDING]) {
      assert.deepEqual(codeLine(fence, p.extraCodeLines), { line: 2, by: "core" });
      const r = checkGroupText(fence, { ...ctx, extraCodeLines: p.extraCodeLines });
      assert.ok(!r.ok && r.check === "code_block" && r.line === 2);
    }
    assert.equal(codeLine("plain prose\nmore", HOSTILE.extraCodeLines), undefined, "non-lines are ignored");
    const shell = "Run this:\n$ make deploy";
    assert.equal(fencedCodeLine(shell), undefined);
    assert.ok(checkGroupText(shell, ctx).ok);
    const r = checkGroupText(shell, { ...ctx, extraCodeLines: ADDING.extraCodeLines });
    assert.ok(!r.ok && r.line === 2 && /this chat platform shows that line as code/.test(r.reason));
    // Core's line wins a tie and an earlier line wins over a later one.
    assert.deepEqual(codeLine("$ a\n```", ADDING.extraCodeLines), { line: 1, by: "adapter" });
    assert.deepEqual(codeLine("```\n$ a", ADDING.extraCodeLines), { line: 1, by: "core" });
  });

  it("an adapter can't keep a query core strips or a link core defangs; one it adds loses its query too", () => {
    const text = "See https://a.example/p?token=1 and docs.example?x=2 or intra/page?id=7.";
    for (const p of [HOSTILE, SILENT]) {
      assert.deepEqual(stripLinkQueries(text, p.extraLinks), stripLinkQueries(text));
      assert.deepEqual(heldLinks(text, new Set(), p.extraLinks), heldLinks(text, new Set()));
    }
    const added = stripLinkQueries(text, ADDING.extraLinks);
    assert.equal(added.text, "See https://a.example/p and docs.example or intra/page");
    assert.equal(added.stripped, stripLinkQueries(text).stripped + 1);
    const held = heldLinks("open intra/page or https://a.example/p", new Set(), ADDING.extraLinks);
    assert.equal(held.text, "open intra[/]page or hxxps://a[.]example/p");
    // A link the session read stays as it is, whoever found it.
    const read = heldLinks(
      "open intra.example/page",
      new Set(["https://intra.example/page"]),
      (t) => t.match(/intra\.example\/\S+/g) ?? [],
    );
    assert.equal(read.text, "open intra.example/page");
  });

  it("an adapter's cut can't join text into a link that keeps its query; a 'link' with whitespace is ignored", () => {
    // Cutting `c?X` to `c` joins `example.c` and `om?q=…` into `example.com?q=secret`: core's pass runs again.
    const joined = stripLinkQueries("see example.c?Xom?q=secret", () => ["c?X"]);
    assert.equal(joined.text, "see example.com");
    assert.equal(stripLinkQueries(joined.text).stripped, 0);
    // A string with whitespace or a newline is no link: cutting it would join the text around it.
    for (const bad of ["a b?x", "line\nnext?y", "tab\tz?w"]) {
      const t = `keep ${bad} as written`;
      assert.deepEqual(
        stripLinkQueries(t, () => [bad]),
        stripLinkQueries(t),
        JSON.stringify(bad),
      );
      assert.deepEqual(
        heldLinks(t, new Set(), () => [bad]),
        heldLinks(t, new Set()),
        JSON.stringify(bad),
      );
    }
  });

  it("property: whatever an adapter returns, core's code line and link stripping stand", () => {
    const pieces = [
      "plain prose",
      "```",
      "    indented",
      "- item",
      "$ make",
      "https://a.example/p?q=1",
      "b.example?z=3",
      "intra/x?y=1",
      "",
    ];
    const text = fc.array(fc.constantFrom(...pieces), { maxLength: 8 }).map((ls) => ls.join("\n"));
    const lines = fc.array(fc.oneof(fc.integer({ min: -3, max: 12 }), fc.double()), { maxLength: 5 });
    const links = fc.array(fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom(...pieces)), {
      maxLength: 4,
    });
    fc.assert(
      fc.property(text, lines, links, (t, ls, ks) => {
        const core = fencedCodeLine(t);
        const both = codeLine(t, () => ls);
        if (core !== undefined) assert.ok(both !== undefined && both.line <= core);
        const s = stripLinkQueries(t, () => ks);
        assert.ok(s.stripped >= stripLinkQueries(t).stripped);
        assert.equal(stripLinkQueries(s.text).stripped, 0);
        assert.ok(heldLinks(t, new Set(), () => ks).changed >= heldLinks(t, new Set()).changed);
      }),
    );
  });

  it("through the reply path: a hostile adapter still gets a fenced reply held and a query stripped", async () => {
    for (const p of [HOSTILE, SILENT]) {
      const g = pathWith(p, { profile: "group" });
      const code = await g.turn.reply({ text: "It retries:\n```go\nfor {}\n```" });
      assert.ok(!code.ok && /^blocked \(code_block\)/.test(code.reason));
      const link = await g.turn.reply({ text: "See https://a.example/p?token=1" });
      assert.ok(link.ok);
      assert.equal(textOf(g.port.sent.at(-1)?.message), "See https://a.example/p");
    }
    const a = pathWith(ADDING, { profile: "group" });
    const shell = await a.turn.reply({ text: "Run this:\n$ make deploy" });
    assert.ok(!shell.ok && /^blocked \(code_block\)/.test(shell.reason));
    assert.ok((await a.turn.reply({ text: "See intra/page?id=7" })).ok);
    assert.equal(textOf(a.port.sent.at(-1)?.message), "See intra/page");
    // A marked session's DM reply: the adapter's link is defanged like core's.
    const dm = pathWith(ADDING, { outside: () => true, readUrls: () => new Set() });
    assert.ok((await dm.turn.reply({ text: "open intra/page" })).ok);
    assert.equal(textOf(dm.port.sent.at(-1)?.message), "open intra[/]page");
  });
});

// ─── the setup list, composed (L9) ───────────────────────────────────────────

describe("the setup list splits until each part fits, under core's 10-row cap (L9)", () => {
  const stops: Array<() => Promise<unknown>> = [];
  after(async () => {
    for (const s of stops) await s();
  });

  async function firstSetup(groups: number, limits?: { buttons?: number }) {
    const P = "fake2";
    const home = mkdtempSync(join(tmpdir(), "fits-"));
    const paths = resolvePaths(home, "fushi");
    mkdirSync(paths.personaDir, { recursive: true });
    writeFileSync(paths.aclFile, `owner: { id: '${P}:owner', tenantId: '${P}:home' }\nchats: []\n`);
    writeFileSync(paths.personaConfigFile, `adapter: ${P}\n`);
    mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(paths.secretsDir, 0o700);
    writeFileSync(paths.secretsFile, "", { mode: 0o600 });
    const mod = fakeAdapterModule(P, limits ? { limits } : {});
    const fushid: Fushid = compose({
      modules: { adapters: { [P]: mod }, runtime: scriptedRuntimeModule(() => [{ end: true }]) },
      paths,
      config: loadConfig(paths, { adapters: [P] }),
      db: openRegistry(paths.registryFile),
      notices: daemonNotices(),
      startedAt: new Date(Date.now() - 60_000),
      log: () => {},
      exit: () => {},
    });
    stops.push(() => fushid.shutdown("console"));
    await fushid.daemon.start();
    const chat = mod.made[0]?.adapter;
    assert.ok(chat);
    for (let i = 1; i <= groups; i++)
      chat.addGroup(`g${i}`, { name: `Group ${i}`, members: { owner: "home", [`p${i}`]: "home" } });
    chat.restore();
    const lists = () =>
      chat.sent.flatMap((s) => (s.op !== "edit" && s.message.form === "setup_list" ? [s.message] : []));
    const end = Date.now() + 15_000;
    while (lists().reduce((n, m) => n + m.rows.length, 0) < groups) {
      if (Date.now() > end)
        throw new Error(`timed out: ${JSON.stringify(lists().map((m) => m.rows.length))}`);
      await settle(20);
    }
    return lists().map((m) => [m.rows.length, m.part]);
  }

  it("a platform taking any card: parts of 10, as before", async () => {
    assert.deepEqual(await firstSetup(12), [
      [10, { index: 1, of: 2 }],
      [2, { index: 2, of: 2 }],
    ]);
  });

  it("a platform taking at most 12 buttons a card (4 a row): parts of 3", async () => {
    assert.deepEqual(await firstSetup(7, { buttons: 12 }), [
      [3, { index: 1, of: 3 }],
      [3, { index: 2, of: 3 }],
      [1, { index: 3, of: 3 }],
    ]);
  });
});

describe("Lark history read: an item without a readable time", () => {
  it("is left out before `limit` and `more` count it, and counted as skipped", async () => {
    const { FakeLarkPlatform } = await import("./support/lark-platform.ts");
    const { LarkAdapter } = await import("../src/adapters/lark/adapter.ts");
    const platform = new FakeLarkPlatform();
    const sdk = platform.sdk();
    const message = sdk.client.im.v1.message as unknown as Record<string, (p: unknown) => Promise<unknown>>;
    const list = message.list?.bind(message);
    assert.ok(list);
    // The platform hands back one item with no `create_time` ahead of the real ones.
    message.list = async (p) => {
      const r = (await list(p)) as { data?: { items?: unknown[] } };
      if (r.data)
        r.data.items = [
          { message_id: "om_untimed", chat_id: "oc_team", msg_type: "text" },
          ...(r.data.items ?? []),
        ];
      return r;
    };
    const adapter = new LarkAdapter({
      appId: "cli_0123456789abcdef",
      sdk,
      store: new RegistryAdapterStore(tempDb()),
      sink: () => {},
    });
    await adapter.start();
    platform.addGroup("oc_team", { users: [{ union: "on_bob", name: "Bob", tenant: "t" }] });
    const T = Date.parse("2026-11-12T08:00:00.000Z");
    for (const [id, dt] of [
      ["om_a", 100],
      ["om_b", 200],
    ] as const)
      platform.postWhileDown({ id, chat: "oc_team", at: T + dt, sender: { union: "on_bob" }, text: id });
    const r = await adapter.readHistory("lark:oc_team", {
      chatKind: "group",
      since: new Date(T),
      until: new Date(T + 1_000),
      limit: 2,
    });
    assert.deepEqual(
      r.messages.map((m) => m.text),
      ["om_a", "om_b"],
    );
    assert.equal(r.more, false);
    assert.equal(r.skipped, 1);
  });
});
